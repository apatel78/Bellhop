import { parseConfig } from "../src/config/config.js";

export const CONFIG_YAML = `
owner_login: Owner
repos:
  - { full_name: owner/app, base: main, setup: npm ci, check: npm test }
ui: { host: bellhop.example.ts.net, tailscale_login: owner@example.com, display_name: Owner }
`;

export const testConfig = () => parseConfig(CONFIG_YAML);
