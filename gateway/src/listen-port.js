'use strict';
/**
 * WHICH PUBLIC PORT THE GATEWAY LISTENS ON.
 *
 * Its own gateway-config.json names it once the install has run. Before that the file is missing (or names
 * no port), and the gateway always took 3000, although the install wizard keeps the port the site's
 * backend/wordjs-config.json already names (`gatewayPort`, the same value the monolith reads): a site
 * prepared for 8080 answered its wizard on 3000, and the address the install then wrote was not the one the
 * wizard had been reached on (QA S3R-05). The gateway's own file wins; then the site config; then 3000.
 */
const DEFAULT_PORT = 3000;

function portOrNull(value) {
    const n = typeof value === 'number' ? value : (typeof value === 'string' && /^\s*[0-9]{1,5}\s*$/.test(value) ? Number(value) : NaN);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/** @returns {{ port: number, source: 'gateway-config' | 'wordjs-config' | 'default' }} */
function resolveListenPort(gatewayConfig, backendConfig) {
    const own = portOrNull(gatewayConfig && gatewayConfig.gatewayPort);
    if (own !== null) return { port: own, source: 'gateway-config' };
    const site = portOrNull(backendConfig && backendConfig.gatewayPort);
    if (site !== null) return { port: site, source: 'wordjs-config' };
    return { port: DEFAULT_PORT, source: 'default' };
}

module.exports = { resolveListenPort, DEFAULT_PORT };
