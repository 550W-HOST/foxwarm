// Also consumed at Main build time, without a local browser or puppeteer installation.
import { toolDefinitions } from '../../browser-node/background/contract.js';

export const PROFILE = { variant: 'headless', windowed: false, keys: true, fullPage: true };
export const definitions = () => toolDefinitions(PROFILE);