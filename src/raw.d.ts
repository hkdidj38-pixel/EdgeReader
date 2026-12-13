// SPDX-License-Identifier: Elastic-2.0
// Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
declare module "*.sql?raw" {
  const content: string;
  export default content;
}
declare module "*.toml?raw" {
  const content: string;
  export default content;
}
