/**
 * Optional backend (ranking/ worker: online ranking + diagnostics). This modified build has none by default:
 * set VITE_RANKING_API at build time to the URL of your own worker to turn both features on.
 */
export const ONLINE_API: string = ((import.meta.env?.VITE_RANKING_API as string | undefined) || '').replace(/\/+$/, '');
export const ONLINE = ONLINE_API !== '';
