import { SELECTION_ATTRIBUTE } from './visual-edit';

/** Runs in the preview iframe and reports only the source marker of the chosen element. */
export const SELECTION_RUNNER_SOURCE = `
const sourceAttribute = ${JSON.stringify(SELECTION_ATTRIBUTE)};
let pickRequest: string | null = null;
const outline = document.createElement('div');
outline.setAttribute('aria-hidden', 'true');
outline.style.cssText = 'all:initial; position:fixed; pointer-events:none; z-index:2147483647; box-sizing:border-box; border:2px solid #2563eb; background:#2563eb1a';

function selectionPost(kind: string, data = {}) {
  window.parent.postMessage({ source: 'atoms-selection', kind, ...TAG, ...data }, '*');
}
function pickTarget(event: Event) {
  const target = event.target instanceof Element ? event.target.closest('[' + sourceAttribute + ']') : null;
  return target && document.getElementById('root')?.contains(target) ? target : null;
}
function showOutline(target: Element | null) {
  if (!target) { outline.remove(); return; }
  const rect = target.getBoundingClientRect();
  Object.assign(outline.style, { left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px' });
  if (!outline.isConnected) document.body.appendChild(outline);
}
function finishPick(id: string | null) {
  selectionPost('picked', { request: pickRequest, id });
  pickRequest = null;
  outline.remove();
}
window.addEventListener('message', (event) => {
  const data = event.data;
  if (event.source !== window.parent || data?.source !== 'atoms-host' || data.kind !== 'selection-mode'
    || data.runId !== TAG.runId || data.sha !== TAG.sha || data.sessionId !== TAG.sessionId) return;
  pickRequest = typeof data.request === 'string' ? data.request : null;
  outline.remove();
});
window.addEventListener('pointermove', (event) => {
  if (pickRequest) showOutline(pickTarget(event));
}, true);
window.addEventListener('pointerout', (event) => {
  if (!event.relatedTarget) outline.remove();
}, true);
window.addEventListener('scroll', () => outline.remove(), true);
const blockAppAction = (event: Event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
};
for (const kind of ['pointerdown', 'pointerup', 'contextmenu']) {
  window.addEventListener(kind, (event) => { if (pickRequest) blockAppAction(event); }, true);
}
window.addEventListener('click', (event) => {
  if (!pickRequest) return;
  blockAppAction(event);
  const id = pickTarget(event)?.getAttribute(sourceAttribute);
  if (id) finishPick(id);
}, true);
window.addEventListener('keydown', (event) => {
  if (pickRequest && event.key === 'Escape') {
    blockAppAction(event);
    finishPick(null);
  }
}, true);
selectionPost('ready');
`;
