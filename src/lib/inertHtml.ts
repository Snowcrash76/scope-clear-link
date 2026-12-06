/**
 * Parse an HTML string WITHOUT running anything in it.
 *
 * `document.createElement('div').innerHTML = html` is NOT safe for untrusted
 * text: the browser loads images straight away, so markup such as
 * `<img src=x onerror=...>` executes even though the div is never attached to
 * the page. DOMParser builds a separate, inert document — no scripts run and
 * no resources load — so it is safe for reading text out of stored HTML.
 */
export function parseHtmlInert(html: string): HTMLElement {
  return new DOMParser().parseFromString(html, 'text/html').body;
}
