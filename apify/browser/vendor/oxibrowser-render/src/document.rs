//! [`RenderDocument`] — the public handle wrapping a Blitz [`BaseDocument`].

use blitz_dom::BaseDocument;
use blitz_dom::DocumentConfig;
use blitz_dom::LocalName;
use blitz_dom::NodeData;
use blitz_dom::QualName;
use blitz_dom::ns;
use blitz_html::HtmlDocument;
use blitz_traits::shell::ColorScheme;
use blitz_traits::shell::Viewport as BlitzViewport;

use std::sync::{LazyLock, RwLock};

use crate::paint;

use blitz_traits::net::{NetHandler, NetProvider, Request as NetRequest};

/// Process-wide `prefers-color-scheme` override (`true` = dark, `false` =
/// light, `None` = no override, i.e. Blitz's built-in `ColorScheme::Light`).
///
/// Set via [`set_color_scheme_override`] before constructing a
/// [`RenderDocument`]; the value is read at construction time and baked into
/// the document's viewport, so Stylo media queries like
/// `@media (prefers-color-scheme: dark)` match accordingly.
static COLOR_SCHEME_OVERRIDE: LazyLock<RwLock<Option<bool>>> = LazyLock::new(|| RwLock::new(None));

/// Override the `prefers-color-scheme` media query result for documents
/// constructed afterwards. `Some(true)` forces dark, `Some(false)` forces
/// light, `None` clears the override (Blitz defaults to light).
pub fn set_color_scheme_override(dark: Option<bool>) {
    *COLOR_SCHEME_OVERRIDE
        .write()
        .expect("color scheme override lock poisoned") = dark;
}

/// Current `prefers-color-scheme` override (`true` = dark, `false` = light,
/// `None` = no override).
pub fn color_scheme_override_dark() -> Option<bool> {
    *COLOR_SCHEME_OVERRIDE
        .read()
        .expect("color scheme override lock poisoned")
}


/// EdgeReader OX cycle-3 local patch (candidate): construction-time DOM
/// resource budget for [`RenderDocument`]. A field value of `0` means
/// unlimited (upstream behavior). When any finite budget is exceeded,
/// `budget_exceeded` latches, further mutations become no-ops (or return
/// [`DOM_BUDGET_EXCEEDED_ID`]), and callers must surface a resource-limit
/// error instead of serving partial output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DomBudget {
    /// Max nodes ever created (parsed + JS-created, cumulative).
    pub max_nodes: usize,
    /// Max retained text bytes (parsed text + created text nodes, cumulative).
    pub max_text_bytes: usize,
    /// Max attribute name+value bytes set (cumulative over set_attribute).
    pub max_attr_bytes: usize,
    /// Max element depth (document root element = depth 1).
    pub max_depth: usize,
}

impl DomBudget {
    pub const UNLIMITED: Self = Self {
        max_nodes: 0,
        max_text_bytes: 0,
        max_attr_bytes: 0,
        max_depth: 0,
    };
    fn is_finite(&self) -> bool {
        self.max_nodes != 0
            || self.max_text_bytes != 0
            || self.max_attr_bytes != 0
            || self.max_depth != 0
    }
    fn nodes_exceeded(&self, n: usize) -> bool {
        self.max_nodes != 0 && n > self.max_nodes
    }
    fn text_exceeded(&self, n: usize) -> bool {
        self.max_text_bytes != 0 && n > self.max_text_bytes
    }
    fn attr_exceeded(&self, n: usize) -> bool {
        self.max_attr_bytes != 0 && n > self.max_attr_bytes
    }
    fn depth_exceeded(&self, d: usize) -> bool {
        self.max_depth != 0 && d > self.max_depth
    }
}

/// Sentinel node id returned by budgeted creation once the budget is
/// exhausted. Real Blitz ids are slab indices far below this; JS-side
/// hooks treat it as an opaque __nodeId and every subsequent mutation
/// no-ops via the latched `budget_exceeded` flag.
pub const DOM_BUDGET_EXCEEDED_ID: NodeId = u32::MAX as usize;

/// Explicit no-network provider (OX cycle-3): replaces reliance on
/// Blitz's implicit `DummyNetProvider` default so "Blitz sub-resource
/// ops never egress" is enforceable by construction in this crate.
/// Every fetch request is dropped without invoking the handler (the
/// same observable semantics as Blitz's dummy).
#[derive(Debug, Default)]
pub struct NoFetchNetProvider;

impl NetProvider for NoFetchNetProvider {
    fn fetch(&self, _doc_id: usize, _request: NetRequest, _handler: Box<dyn NetHandler>) {
        // Intentionally dropped: no network access from the renderer.
    }
}

/// Map the process-wide override to Blitz's shell `ColorScheme` for viewport
/// assembly. `None` (no override) falls back to `Light`, matching the previous
/// hardcoded value.
fn effective_color_scheme() -> ColorScheme {
    match color_scheme_override_dark() {
        Some(true) => ColorScheme::Dark,
        Some(false) | None => ColorScheme::Light,
    }
}

/// Opaque handle to a node within a [`RenderDocument`]. Maps to Blitz's `usize`
/// node id. Only valid for the [`RenderDocument`] that minted it.
pub type NodeId = usize;

/// Error returned by the rendering pipeline.
#[derive(Debug)]
pub enum RenderError {
    /// Blitz/Stylo/vello_cpu reported an error.
    Render(String),
    /// PNG decoding failed (invalid data or unsupported format).
    Decode(String),
    /// PNG encoding failed.
    Encode(String),
}

impl std::fmt::Display for RenderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RenderError::Render(m) => write!(f, "render error: {m}"),
            RenderError::Decode(m) => write!(f, "png decode error: {m}"),
            RenderError::Encode(m) => write!(f, "png encode error: {m}"),
        }
    }
}

impl std::error::Error for RenderError {}

/// Logical viewport for document layout.
#[derive(Debug, Clone, Copy)]
pub struct Viewport {
    /// CSS pixel width.
    pub width: u32,
    /// CSS pixel height.
    pub height: u32,
    /// Device pixel ratio (1.0 = no hi-dpi scaling).
    pub scale: f64,
}

impl Default for Viewport {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 720,
            scale: 1.0,
        }
    }
}

/// Options for [`RenderDocument::capture_png`].
#[derive(Debug, Clone, Copy, Default)]
pub struct CaptureOpts {
    /// Override the document viewport size. If `None`, the document's current
    /// viewport is used.
    pub viewport: Option<Viewport>,
    /// Render the full document height (ignoring the viewport height), like a
    /// browser's full-page screenshot. The viewport width is still respected.
    pub full_page: bool,
}

/// Build a `QualName` for an HTML-namespaced element/attribute from a runtime
/// tag/name string (no macro-literal required).
fn html_name(local: &str) -> QualName {
    QualName::new(None, ns!(html), LocalName::from(local))
}

/// A Blitz-backed renderable document.
///
/// Owns a [`BaseDocument`] that has already been parsed, style-resolved and
/// laid out. Not `Send` — must be used from a single thread (see crate docs).
pub struct RenderDocument {
    doc: BaseDocument,
    viewport: Viewport,
    tree_revision: u64,
    next_incarnation: u64,
    incarnations: std::collections::HashMap<NodeId, u64>,
    attachments: std::collections::HashMap<NodeId, u64>,
    budget: DomBudget,
    created_nodes: usize,
    text_bytes: usize,
    attr_bytes: usize,
    exceeded: bool,
}

/// OX cycle-4: cheap pre-parse node estimate. Counts element-open
/// candidates (`<` followed by an ASCII letter) and assumes each element
/// may also carry a text node (estimate = opens * 2). Over-estimate is
/// intentional (fail closed): raw-text content containing literal tags
/// (e.g. `<div>` inside a script string) may over-count and deny a page
/// that would have fit — acceptable for the bounded extraction bridge,
/// where the alternative is unbounded Blitz parse intermediates.
fn estimate_nodes_exceeds(html: &str, max_nodes: usize) -> bool {
    if max_nodes == 0 {
        return false;
    }
    let bytes = html.as_bytes();
    let mut opens = 0usize;
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        if bytes[i] == b'<' && bytes[i + 1].is_ascii_alphabetic() {
            opens = opens.saturating_add(1);
            if opens.saturating_mul(2) > max_nodes {
                return true;
            }
        }
        i += 1;
    }
    false
}

impl RenderDocument {
    // ── Construction ───────────────────────────────────────────────────────

    /// Parse HTML, resolve styles (Stylo), and lay out (Taffy) for `viewport`.
    ///
    /// `base_url`, if provided, is used to resolve linked resources
    /// (stylesheets, images, fonts).
    pub fn from_html(
        html: &str,
        base_url: Option<&str>,
        viewport: Viewport,
    ) -> Result<Self, RenderError> {
        Self::from_html_with_budget(html, base_url, viewport, DomBudget::UNLIMITED)
    }

    /// Like [`Self::from_html`], but enforces a construction-time
    /// [`DomBudget`] over the parsed tree BEFORE style/layout resolve:
    /// counts nodes/text/attr bytes/depth once after parse; on excess the
    /// document is returned latched `budget_exceeded` with resolve skipped
    /// (callers must error, never serve the partial tree).
    pub fn from_html_with_budget(
        html: &str,
        base_url: Option<&str>,
        viewport: Viewport,
        budget: DomBudget,
    ) -> Result<Self, RenderError> {
        // base_url MUST be in DocumentConfig: blitz-html resolves eager
        // sub-resource ops (<img src>) DURING parsing, before the post-parse
        // `set_base_url` runs — without this, a relative img URL panics
        // (resolved against blitz's data: default).
        // OX cycle-4: pre-parse estimate — an over-budget document is
        // never handed to the Blitz parser at all (parse intermediates
        // are the one allocation the mutation counters cannot bound).
        let parse_exceeded = estimate_nodes_exceeds(html, budget.max_nodes);
        let effective_html = if parse_exceeded {
            "<html><head></head><body></body></html>"
        } else {
            html
        };
        let config = DocumentConfig {
            base_url: base_url.map(str::to_string),
            net_provider: Some(std::sync::Arc::new(NoFetchNetProvider)),
            ..DocumentConfig::default()
        };
        let mut doc = HtmlDocument::from_html(effective_html, config).into_inner();

        if let Some(url) = base_url {
            doc.set_base_url(url);
        }

        // Critical: set the viewport BEFORE resolve, otherwise Taffy lays out
        // against a (0,0) window and flexbox children collapse to zero size.
        doc.set_viewport(BlitzViewport::new(
            viewport.width,
            viewport.height,
            viewport.scale as f32,
            effective_color_scheme(),
        ));

        let mut created_nodes = 0usize;
        let mut text_bytes = 0usize;
        let mut attr_bytes = 0usize;
        let mut exceeded = parse_exceeded;
        if budget.is_finite() {
            let root_id = doc.root_element().id;
            let mut stack: Vec<(NodeId, usize)> = vec![(root_id, 1)];
            while let Some((id, depth)) = stack.pop() {
                let Some(node) = doc.get_node(id) else { continue };
                created_nodes = created_nodes.saturating_add(1);
                if budget.depth_exceeded(depth) {
                    exceeded = true;
                }
                if let NodeData::Text(text) = &node.data {
                    text_bytes = text_bytes.saturating_add(text.content.len());
                }
                if let Some(attrs) = node.attrs() {
                    for a in attrs {
                        attr_bytes = attr_bytes.saturating_add(a.name.local.len() + a.value.len());
                    }
                }
                for &child in &node.children {
                    stack.push((child, depth + 1));
                }
            }
            if budget.nodes_exceeded(created_nodes)
                || budget.text_exceeded(text_bytes)
                || budget.attr_exceeded(attr_bytes)
            {
                exceeded = true;
            }
        }

        if !exceeded {
            // Drive Stylo restyle + Taffy relayout once so the tree is paint-ready.
            doc.resolve(0.0);
        }

        Ok(Self {
            doc,
            viewport,
            tree_revision: 0,
            next_incarnation: 1,
            incarnations: Default::default(),
            attachments: Default::default(),
            budget,
            created_nodes,
            text_bytes,
            attr_bytes,
            exceeded,
        })
    }

    /// Like [`from_html`](Self::from_html), but registers the supplied webfont
    /// bytes into a Parley `FontContext` used for layout — the `@font-face`
    /// path. Each entry is raw font-file bytes (TTF/OTF/WOFF/WOFF2; WOFF is
    /// decoded by Blitz). Families are auto-detected from the font's own name
    /// tables, so a CSS `font-family: 'X'` matches a font whose internal family
    /// is `X`. System fonts remain available for non-`@font-face` text. No Blitz
    /// fork is required: `DocumentConfig.font_ctx` is public.
    pub fn from_html_with_fonts(
        html: &str,
        base_url: Option<&str>,
        viewport: Viewport,
        fonts: &[Vec<u8>],
    ) -> Result<Self, RenderError> {
        Self::from_html_with_fonts_and_budget(html, base_url, viewport, fonts, DomBudget::UNLIMITED)
    }

    /// [`Self::from_html_with_fonts`] with a construction-time [`DomBudget`]
    /// enforced before resolve (see [`Self::from_html_with_budget`]).
    pub fn from_html_with_fonts_and_budget(
        html: &str,
        base_url: Option<&str>,
        viewport: Viewport,
        fonts: &[Vec<u8>],
        budget: DomBudget,
    ) -> Result<Self, RenderError> {
        let mut config = DocumentConfig {
            // See from_html: eager <img> ops resolve during parsing, so the
            // base URL has to be present in the config, not just post-parse.
            base_url: base_url.map(str::to_string),
            net_provider: Some(std::sync::Arc::new(NoFetchNetProvider)),
            ..DocumentConfig::default()
        };
        if !fonts.is_empty() {
            config.font_ctx = Some(build_font_ctx(fonts));
        }
        let parse_exceeded = estimate_nodes_exceeds(html, budget.max_nodes);
        let effective_html = if parse_exceeded {
            "<html><head></head><body></body></html>"
        } else {
            html
        };
        let mut doc = HtmlDocument::from_html(effective_html, config).into_inner();
        if let Some(url) = base_url {
            doc.set_base_url(url);
        }
        doc.set_viewport(BlitzViewport::new(
            viewport.width,
            viewport.height,
            viewport.scale as f32,
            effective_color_scheme(),
        ));
        let mut created_nodes = 0usize;
        let mut text_bytes = 0usize;
        let mut attr_bytes = 0usize;
        let mut exceeded = parse_exceeded;
        if budget.is_finite() {
            let root_id = doc.root_element().id;
            let mut stack: Vec<(NodeId, usize)> = vec![(root_id, 1)];
            while let Some((id, depth)) = stack.pop() {
                let Some(node) = doc.get_node(id) else { continue };
                created_nodes = created_nodes.saturating_add(1);
                if budget.depth_exceeded(depth) {
                    exceeded = true;
                }
                if let NodeData::Text(text) = &node.data {
                    text_bytes = text_bytes.saturating_add(text.content.len());
                }
                if let Some(attrs) = node.attrs() {
                    for a in attrs {
                        attr_bytes = attr_bytes.saturating_add(a.name.local.len() + a.value.len());
                    }
                }
                for &child in &node.children {
                    stack.push((child, depth + 1));
                }
            }
            if budget.nodes_exceeded(created_nodes)
                || budget.text_exceeded(text_bytes)
                || budget.attr_exceeded(attr_bytes)
            {
                exceeded = true;
            }
        }
        if !exceeded {
            doc.resolve(0.0);
        }
        Ok(Self {
            doc,
            viewport,
            tree_revision: 0,
            next_incarnation: 1,
            incarnations: Default::default(),
            attachments: Default::default(),
            budget,
            created_nodes,
            text_bytes,
            attr_bytes,
            exceeded,
        })
    }

    /// Whether a finite [`DomBudget`] has been exhausted. Once true it
    /// latches for the life of this document; mutations no-op.
    pub fn budget_exceeded(&self) -> bool {
        self.exceeded
    }

    /// (created_nodes, text_bytes, attr_bytes) counters, for tests/diagnostics.
    pub fn dom_counters(&self) -> (usize, usize, usize) {
        (self.created_nodes, self.text_bytes, self.attr_bytes)
    }

    /// Replace the construction budget. Intended for freshly built
    /// documents before any JS mutation; counters are NOT reset (they
    /// reflect allocations already made, including parse).
    pub fn set_dom_budget(&mut self, budget: DomBudget) {
        self.budget = budget;
        if budget.nodes_exceeded(self.created_nodes)
            || budget.text_exceeded(self.text_bytes)
            || budget.attr_exceeded(self.attr_bytes)
        {
            self.exceeded = true;
        }
    }

    fn depth_of(&self, node: NodeId) -> usize {
        // Root element (<html>) is depth 1; the synthesized document
        // wrapper above it is not counted (matches serializer depth).
        let root_id = self.doc.root_element().id;
        let mut depth = 1usize;
        let mut cur = node;
        while cur != root_id {
            match self.doc.get_node(cur).and_then(|n| n.parent) {
                Some(parent) => {
                    cur = parent;
                    depth += 1;
                    if depth > 1_000_000 {
                        break; // defensive; tree is acyclic by construction
                    }
                }
                None => break,
            }
        }
        depth
    }

    fn subtree_height_exceeds(&self, node: NodeId, rel_cap: usize) -> bool {
        // Early-exit walk: true as soon as any descendant sits deeper
        // than rel_cap below `node` (node itself = rel depth 0).
        let mut stack: Vec<(NodeId, usize)> = vec![(node, 0)];
        let mut steps = 0usize;
        while let Some((id, rel)) = stack.pop() {
            if rel > rel_cap {
                return true;
            }
            steps += 1;
            if steps > self.created_nodes.saturating_add(1) {
                return false; // defensive bound; cannot exceed created count in a tree
            }
            if let Some(n) = self.doc.get_node(id) {
                for &child in &n.children {
                    stack.push((child, rel + 1));
                }
            }
        }
        false
    }

    fn check_depth_for_insert(&mut self, parent: NodeId, child: NodeId) -> bool {
        // Returns true when the insert may proceed.
        if self.max_depth_zero() || self.exceeded {
            return !self.exceeded;
        }
        let parent_depth = self.depth_of(parent);
        if self.budget.depth_exceeded(parent_depth + 1) {
            self.exceeded = true;
            return false;
        }
        let rel_cap = self.budget.max_depth.saturating_sub(parent_depth + 1);
        if self.subtree_height_exceeds(child, rel_cap) {
            self.exceeded = true;
            return false;
        }
        true
    }

    fn max_depth_zero(&self) -> bool {
        self.budget.max_depth == 0
    }

    /// Borrow the inner [`BaseDocument`] (read-only).
    pub fn document(&self) -> &BaseDocument {
        &self.doc
    }
    /// The viewport this document was constructed (and laid out) against.
    pub fn viewport(&self) -> Viewport {
        self.viewport
    }

    /// Borrow the inner [`BaseDocument`] mutably. Callers are responsible for
    /// re-running [`BaseDocument::resolve`] after mutation before capturing.
    pub fn document_mut(&mut self) -> &mut BaseDocument {
        self.tree_revision += 1;
        self.incarnations.clear();
        self.attachments.clear();
        &mut self.doc
    }

    /// Injects a canvas element's RGBA8 drawing-buffer readback so blitz's
    /// normal image compositing (`draw_image` → object-fit) paints it. Same
    /// path as a decoded `<img>`: replace `SpecialElementData`, clear the
    /// node's style cache, and flag full damage.
    ///
    /// `document_mut` semantics apply (revision bump + incarnation reset).
    pub fn set_canvas_bitmap(
        &mut self,
        node: NodeId,
        width: u32,
        height: u32,
        rgba: std::sync::Arc<Vec<u8>>,
    ) -> bool {
        use blitz_dom::node::{ImageData, RasterImageData, SpecialElementData};
        use style::selector_parser::RestyleDamage;

        let doc = self.document_mut();
        let Some(node_ref) = doc.get_node_mut(node) else {
            return false;
        };
        let Some(el) = node_ref.element_data_mut() else {
            return false;
        };
        el.special_data = SpecialElementData::Image(Box::new(ImageData::Raster(
            RasterImageData::new(width, height, rgba),
        )));
        node_ref.cache.clear();
        // blitz-dom's private ALL_DAMAGE is the full damage bitset (0b1111111).
        node_ref.insert_damage(RestyleDamage::from_bits_retain(0b0111_1111));
        true
    }

    /// Invalidates observed targets on every structural edit, even a detach/reinsert.
    pub fn tree_revision(&self) -> u64 {
        self.tree_revision
    }

    /// Slab node IDs can be reused; an incarnation cannot.
    pub fn node_incarnation(&mut self, node: NodeId) -> Option<u64> {
        self.doc.get_node(node)?;
        if let Some(token) = self.incarnations.get(&node) {
            return Some(*token);
        }
        let token = self.next_incarnation;
        self.next_incarnation += 1;
        self.incarnations.insert(node, token);
        Some(token)
    }

    pub fn node_attachment_revision(&self, node: NodeId) -> u64 {
        self.attachments.get(&node).copied().unwrap_or(0)
    }

    fn mark_attachment_subtree(&mut self, node: NodeId) {
        let mut pending = vec![node];
        let mut seen = std::collections::HashSet::new();
        while let Some(id) = pending.pop() {
            if !seen.insert(id) {
                continue;
            }
            if let Some(node) = self.doc.get_node(id) {
                pending.extend_from_slice(&node.children);
            }
            self.attachments.insert(id, self.tree_revision);
        }
    }

    // ── Queries ────────────────────────────────────────────────────────────

    /// The root element's node id (the `<html>` element).
    pub fn root_element_id(&self) -> NodeId {
        self.doc.root_element().id
    }

    /// First node matching a CSS selector, or `None`.
    pub fn query_selector(&self, selector: &str) -> Option<NodeId> {
        self.doc.query_selector(selector).ok().flatten()
    }

    /// All nodes matching a CSS selector.
    pub fn query_selector_all(&self, selector: &str) -> Vec<NodeId> {
        self.doc
            .query_selector_all(selector)
            .map(|s| s.to_vec())
            .unwrap_or_default()
    }

    /// The tag name of `node` (lowercased), or `None` if not an element.
    pub fn tag_name(&self, node: NodeId) -> Option<String> {
        self.doc
            .get_node(node)
            .and_then(|n| n.data.downcast_element())
            .map(|e| e.name.local.to_string())
    }

    /// An attribute value on `node`, or `None`.
    pub fn node_attr(&self, node: NodeId, name: &str) -> Option<String> {
        let target = LocalName::from(name);
        self.doc
            .get_node(node)
            .and_then(|n| n.attrs())
            .and_then(|attrs| attrs.iter().find(|a| a.name.local == target))
            .map(|a| a.value.clone())
    }

    /// All attributes of `node` as `(name, value)` pairs, or empty.
    pub fn node_attributes(&self, node: NodeId) -> Vec<(String, String)> {
        self.doc
            .get_node(node)
            .and_then(|n| n.attrs())
            .map(|attrs| {
                attrs
                    .iter()
                    .map(|a| (a.name.local.to_string(), a.value.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Recursive text content of `node` (text node's content, or concatenation
    /// of descendant text for an element).
    pub fn node_text(&self, node: NodeId) -> String {
        let mut out = String::new();
        self.collect_text(node, &mut out);
        out
    }

    fn collect_text(&self, node_id: NodeId, out: &mut String) {
        if let Some(node) = self.doc.get_node(node_id) {
            match &node.data {
                NodeData::Text(t) => out.push_str(&t.content),
                _ => {
                    for &child in &node.children {
                        self.collect_text(child, out);
                    }
                }
            }
        }
    }

    // ── Mutation ───────────────────────────────────────────────────────────
    //
    // Each mutation goes through `BaseDocument::mutate()`, which returns a
    // short-lived `DocumentMutator` that flushes style/layout damage on drop.
    // After a batch of mutations, the next [`Self::capture_png`] re-runs
    // `resolve()` so the painted frame reflects the changes.

    /// Create a new element node (detached; use [`Self::append_child`] to
    /// attach it).
    pub fn create_element(&mut self, tag: &str) -> NodeId {
        if self.exceeded {
            return DOM_BUDGET_EXCEEDED_ID;
        }
        self.created_nodes = self.created_nodes.saturating_add(1);
        if self.budget.nodes_exceeded(self.created_nodes) {
            self.exceeded = true;
            return DOM_BUDGET_EXCEEDED_ID;
        }
        self.tree_revision += 1;
        let id = self.doc.mutate().create_element(html_name(tag), Vec::new());
        self.incarnations.remove(&id);
        self.node_incarnation(id);
        id
    }

    /// Create a new text node (detached).
    pub fn create_text_node(&mut self, text: &str) -> NodeId {
        if self.exceeded {
            return DOM_BUDGET_EXCEEDED_ID;
        }
        self.created_nodes = self.created_nodes.saturating_add(1);
        self.text_bytes = self.text_bytes.saturating_add(text.len());
        if self.budget.nodes_exceeded(self.created_nodes)
            || self.budget.text_exceeded(self.text_bytes)
        {
            self.exceeded = true;
            return DOM_BUDGET_EXCEEDED_ID;
        }
        self.tree_revision += 1;
        let id = self.doc.create_text_node(text);
        self.incarnations.remove(&id);
        self.node_incarnation(id);
        id
    }

    /// Append `child` to `parent`'s children.
    pub fn append_child(&mut self, parent: NodeId, child: NodeId) {
        if self.exceeded || !self.check_depth_for_insert(parent, child) {
            return;
        }
        self.tree_revision += 1;
        self.mark_attachment_subtree(child);
        self.doc.mutate().append_children(parent, &[child]);
    }

    /// Insert `new_node` before `anchor` under the same parent.
    pub fn insert_before(&mut self, anchor: NodeId, new_node: NodeId) {
        if self.exceeded {
            return;
        }
        let parent = self.doc.get_node(anchor).and_then(|n| n.parent);
        match parent {
            Some(p) => {
                if !self.check_depth_for_insert(p, new_node) {
                    return;
                }
            }
            None => return,
        }
        self.tree_revision += 1;
        self.mark_attachment_subtree(new_node);
        self.doc.mutate().insert_nodes_before(anchor, &[new_node]);
    }

    /// First child id of `node`, if any.
    pub fn first_child(&self, node: NodeId) -> Option<NodeId> {
        self.doc
            .get_node(node)
            .and_then(|n| n.children.first().copied())
    }

    /// Last child id of `node`, if any.
    pub fn last_child(&self, node: NodeId) -> Option<NodeId> {
        self.doc
            .get_node(node)
            .and_then(|n| n.children.last().copied())
    }

    /// All child ids of `node`, in document order.
    pub fn children_ids(&self, node: NodeId) -> Vec<NodeId> {
        self.doc
            .get_node(node)
            .map(|n| n.children.clone())
            .unwrap_or_default()
    }

    /// Next sibling id of `node`, if any.
    pub fn next_sibling(&self, node: NodeId) -> Option<NodeId> {
        let parent = self.doc.get_node(node).and_then(|n| n.parent)?;
        let siblings = self.doc.get_node(parent)?.children.clone();
        let idx = siblings.iter().position(|&c| c == node)?;
        siblings.get(idx + 1).copied()
    }

    /// Previous sibling id of `node`, if any.
    pub fn previous_sibling(&self, node: NodeId) -> Option<NodeId> {
        let parent = self.doc.get_node(node).and_then(|n| n.parent)?;
        let siblings = self.doc.get_node(parent)?.children.clone();
        let idx = siblings.iter().position(|&c| c == node)?;
        if idx == 0 {
            None
        } else {
            siblings.get(idx - 1).copied()
        }
    }

    /// Node kind: "element" | "text" | other.
    pub fn node_kind(&self, node: NodeId) -> Option<&'static str> {
        self.doc.get_node(node).map(|n| {
            if n.is_element() {
                "element"
            } else if n.is_text_node() {
                "text"
            } else {
                "other"
            }
        })
    }

    /// Text content of a text node.
    pub fn text_of(&self, node: NodeId) -> Option<String> {
        self.doc
            .get_node(node)
            .and_then(|n| n.text_data().map(|t| t.content.clone()))
    }

    /// Parent id of `node`, if any.
    pub fn parent_id(&self, node: NodeId) -> Option<NodeId> {
        self.doc.get_node(node).and_then(|n| n.parent)
    }

    /// Set (or replace) an attribute on `node`.
    pub fn set_attribute(&mut self, node: NodeId, name: &str, value: &str) {
        if self.exceeded {
            return;
        }
        self.attr_bytes = self.attr_bytes.saturating_add(name.len() + value.len());
        if self.budget.attr_exceeded(self.attr_bytes) {
            self.exceeded = true;
            return;
        }
        self.doc
            .mutate()
            .set_attribute(node, html_name(name), value);
    }

    /// Remove an attribute from `node`.
    pub fn remove_attribute(&mut self, node: NodeId, name: &str) {
        self.doc.mutate().clear_attribute(node, html_name(name));
    }

    /// Set an inline style property on `node` (e.g. `color`, `background-color`).
    pub fn set_inline_style(&mut self, node: NodeId, property: &str, value: &str) {
        self.doc.set_style_property(node, property, value);
    }

    /// Replace `node`'s children with a single text node containing `text`.
    pub fn set_text(&mut self, node: NodeId, text: &str) {
        let children: Vec<NodeId> = self
            .doc
            .get_node(node)
            .map(|n| n.children.clone())
            .unwrap_or_default();
        for child in children {
            self.remove_node(child);
        }
        let text_id = self.create_text_node(text);
        self.append_child(node, text_id);
    }

    /// Detach `node` from its parent. Blitz preserves the node and listeners.
    pub fn remove_node(&mut self, node: NodeId) {
        // OX cycle-4: sentinel/invalid ids (budget-exceeded creation) and
        // post-budget removals are no-ops; Blitz mutate on an unknown id
        // must never be reached (panic = process abort under panic=abort).
        if self.exceeded || self.doc.get_node(node).is_none() {
            return;
        }
        self.tree_revision += 1;
        self.mark_attachment_subtree(node);
        self.doc.mutate().remove_node(node);
    }

    /// The laid-out box of `node` in CSS pixels: `(x, y, width, height)`.
    ///
    /// Valid only after a resolve (construction or `capture_png` both resolve).
    /// Returns zeros for unknown nodes or non-finite layouts.
    pub fn node_layout_rect(&self, node: NodeId) -> (f64, f64, f64, f64) {
        let Some(n) = self.doc.get_node(node) else {
            return (0.0, 0.0, 0.0, 0.0);
        };
        let loc = n.final_layout.location;
        let size = n.final_layout.size;
        let (x, y, w, h) = (
            loc.x as f64,
            loc.y as f64,
            size.width as f64,
            size.height as f64,
        );
        if [x, y, w, h].iter().all(|v| v.is_finite()) {
            (x, y, w, h)
        } else {
            (0.0, 0.0, 0.0, 0.0)
        }
    }

    // ── Capture ────────────────────────────────────────────────────────────

    /// The laid-out content size in CSS pixels (from the root element's
    /// `final_layout`). Valid only after [`Self::from_html`] (which resolves).
    pub fn content_size(&self) -> (u32, u32) {
        let size = self.doc.root_element().final_layout.size;
        let w = if size.width.is_finite() && size.width > 0.0 {
            size.width.ceil() as u32
        } else {
            self.viewport.width
        };
        let h = if size.height.is_finite() && size.height > 0.0 {
            size.height.ceil() as u32
        } else {
            self.viewport.height
        };
        (w, h)
    }

    /// Render the current document state to a PNG. Re-runs Stylo/Taffy resolve
    /// first, so any mutations since construction are reflected.
    pub fn capture_png(&mut self, opts: &CaptureOpts) -> Result<Vec<u8>, RenderError> {
        let viewport = opts.viewport.unwrap_or(self.viewport);
        paint::capture_png(&mut self.doc, viewport, opts.full_page)
    }
}

/// Build a Parley `FontContext` that keeps system fonts available and registers
/// each supplied webfont (auto-detecting its family from the font's name tables).
/// Empty input returns a context equivalent to the document default.
fn build_font_ctx(fonts: &[Vec<u8>]) -> parley::FontContext {
    use parley::fontique::{Blob, Collection, CollectionOptions, SourceCache};
    use std::sync::Arc;
    let mut ctx = parley::FontContext {
        source_cache: SourceCache::new_shared(),
        collection: Collection::new(CollectionOptions {
            shared: false,
            // Native build: keep system fonts so ordinary text still renders,
            // and layer the @font-face fonts on top.
            system_fonts: !cfg!(target_arch = "wasm32"),
        }),
    };
    for bytes in fonts {
        let decoded = blitz_dom::decode_font_bytes(bytes).into_owned();
        ctx.collection
            .register_fonts(Blob::new(Arc::new(decoded) as _), None);
    }
    ctx
}

#[cfg(test)]
mod dom_budget_tests {
    use super::*;

    fn vp() -> Viewport {
        Viewport { width: 800, height: 600, scale: 1.0 }
    }

    #[test]
    fn parse_counts_and_exceeds_tiny_budget() {
        let html = "<html><body><p>hello</p><p>world</p></body></html>";
        let ok = RenderDocument::from_html_with_budget(
            html, None, vp(),
            DomBudget { max_nodes: 1000, max_text_bytes: 1000, max_attr_bytes: 1000, max_depth: 64 },
        ).unwrap();
        assert!(!ok.budget_exceeded());
        let (nodes, text, _) = ok.dom_counters();
        assert!(nodes >= 5, "nodes={nodes}");
        assert!(text >= 10, "text={text}");

        let tiny = RenderDocument::from_html_with_budget(
            html, None, vp(),
            DomBudget { max_nodes: 2, ..DomBudget::UNLIMITED },
        ).unwrap();
        assert!(tiny.budget_exceeded());
    }

    #[test]
    fn create_beyond_node_cap_returns_sentinel() {
        let mut doc = RenderDocument::from_html_with_budget(
            "<html><body></body></html>", None, vp(),
            DomBudget { max_nodes: 8, ..DomBudget::UNLIMITED },
        ).unwrap();
        let mut saw_sentinel = false;
        for _ in 0..64 {
            let id = doc.create_element("div");
            if id == DOM_BUDGET_EXCEEDED_ID {
                saw_sentinel = true;
                break;
            }
        }
        assert!(saw_sentinel, "expected sentinel once node cap hit");
        assert!(doc.budget_exceeded());
        // Post-exceed creation stays a cheap no-op sentinel.
        assert_eq!(doc.create_text_node("x"), DOM_BUDGET_EXCEEDED_ID);
    }

    #[test]
    fn text_and_attr_budgets_latch() {
        let mut doc = RenderDocument::from_html_with_budget(
            "<html><body></body></html>", None, vp(),
            DomBudget { max_nodes: 10_000, max_text_bytes: 16, max_attr_bytes: 8, max_depth: 64 },
        ).unwrap();
        let root = doc.root_element_id();
        doc.set_attribute(root, "class", "waytoolongvalue");
        assert!(doc.budget_exceeded(), "attr budget must latch");
    }

    #[test]
    fn depth_budget_latches_on_deep_append_chain() {
        let mut doc = RenderDocument::from_html_with_budget(
            "<html><body></body></html>", None, vp(),
            DomBudget { max_nodes: 10_000, max_depth: 4, ..DomBudget::UNLIMITED },
        ).unwrap();
        assert!(!doc.budget_exceeded());
        let body = doc.children_ids(doc.root_element_id()).into_iter().find(|&id| doc.tag_name(id).as_deref() == Some("body")).expect("body");
        let mut parent = body;
        for _ in 0..16 {
            let child = doc.create_element("div");
            if child == DOM_BUDGET_EXCEEDED_ID { break; }
            doc.append_child(parent, child);
            if doc.budget_exceeded() { break; }
            parent = child;
        }
        assert!(doc.budget_exceeded(), "deep append chain must latch depth budget");
    }

    #[test]
    fn pre_parse_estimate_denies_oversized_markup() {
        // 2000 elements of markup vs a 50-node budget: the estimate must
        // trip and the returned doc is the minimal stub, already latched.
        let big = format!("<html><body>{}</body></html>", "<div><p>x</p></div>".repeat(2000));
        let doc = RenderDocument::from_html_with_budget(
            &big, None, vp(),
            DomBudget { max_nodes: 50, ..DomBudget::UNLIMITED },
        ).unwrap();
        assert!(doc.budget_exceeded());
        let (nodes, _, _) = doc.dom_counters();
        assert!(nodes <= 8, "stub doc must not carry the parsed tree, nodes={nodes}");
    }

    #[test]
    fn remove_unknown_node_is_noop() {
        let mut doc = RenderDocument::from_html(
            "<html><body><p>x</p></body></html>", None, vp(),
        ).unwrap();
        doc.remove_node(DOM_BUDGET_EXCEEDED_ID);
        doc.remove_node(usize::MAX);
        assert!(!doc.budget_exceeded());
    }

    #[test]
    fn unlimited_default_unaffected() {
        let mut doc = RenderDocument::from_html(
            "<html><body><p>x</p></body></html>", None, vp(),
        ).unwrap();
        assert!(!doc.budget_exceeded());
        let id = doc.create_element("div");
        assert_ne!(id, DOM_BUDGET_EXCEEDED_ID);
    }
}

