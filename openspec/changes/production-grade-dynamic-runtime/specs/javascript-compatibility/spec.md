# JavaScript compatibility

## ADDED Requirements

### Requirement: Supported compatibility is documented and reproducible

The OxiBrowser/Boa backend SHALL publish an explicit compatibility matrix tied to pinned Rust/OxiBrowser/Boa revisions and deterministic fixtures. Passing a fixture suite SHALL not be described as full browser compatibility.

#### Scenario: Framework fixture run

- **WHEN** compatibility CI runs the controlled fixture suite
- **THEN** it records per-fixture pass/fail, extracted text correctness, final URL, timing, and relevant runtime revisions for React client rendering and hydration, Next.js client navigation, Vue, Angular, and Svelte

#### Scenario: Unsupported API is exercised

- **WHEN** a fixture uses an unsupported browser API or behavior
- **THEN** the documented matrix names the limitation and the extraction result is marked incomplete/failing rather than silently presented as equivalent to a full browser

### Requirement: Async and DOM behavior is exercised under bounded conditions

Fixtures SHALL cover delayed mutations, Promise/microtask progression, bounded timers, asynchronous Fetch and XHR, ES modules/dynamic import, Shadow DOM, lazy content, client-side routing, DOM events, and serialization after supported readiness. Every test SHALL have an absolute deadline and a bounded DOM/resource budget.

#### Scenario: Delayed content settles

- **WHEN** a fixture creates content asynchronously within the readiness deadline
- **THEN** the expected content appears in the serialized DOM and shared extracted output

#### Scenario: Infinite loop or never-settling task

- **WHEN** fixture JavaScript loops forever or schedules work that never settles
- **THEN** the worker is terminated within the configured deadline, cleanup is confirmed, and no successful dynamic result is returned

### Requirement: Browser state is isolated between requests

Each unrelated extraction SHALL use a fresh browser context/process with no shared cookies, storage, cache, service-worker state, or other mutable page state. Any unsupported or unverifiable persistence mechanism SHALL be disabled.

#### Scenario: State-leak canary

- **WHEN** request A writes a unique cookie/localStorage/sessionStorage value and request B visits the same controlled origin in a fresh attempt
- **THEN** request B cannot observe the value from request A
