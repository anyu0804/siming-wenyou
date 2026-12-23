import { isFieldBattleOwner, isTextInput } from './input-owner';
import { appStore } from './store';
import { toolIcon, type ToolIcon } from './tool-icons';

/** Drawers keep their DOM and tool state while closed. Only one can cover the map at a time. */
export function initToolDock(dock: HTMLElement, toggleFrame: () => void): void {
  const bar = document.getElementById('wenyou-theater-bar')!;
  const status = bar.querySelector<HTMLElement>('[role="status"]')!;
  const battle = document.getElementById('battle-panel')!;
  const battleToggle = document.getElementById('battle-open')!;
  const closeBattle = document.getElementById('battle-close')!;
  const drawers = new Map<HTMLElement, HTMLButtonElement>();
  const embedded = window.parent !== window;
  dock.classList.toggle('embedded', embedded);
  dock.setAttribute('role', 'group');
  dock.setAttribute('aria-label', '沙盘工具');

  function makeButton(id: string, label: string, icon: ToolIcon): HTMLButtonElement {
    const trigger = document.createElement('button');
    trigger.id = id;
    trigger.type = 'button';
    trigger.title = label;
    trigger.setAttribute('aria-label', label);
    trigger.innerHTML = toolIcon(icon) + '<span>' + label + '</span>';
    dock.insertBefore(trigger, battleToggle);
    return trigger;
  }

  function closeDrawers() {
    for (const [panel, button] of drawers) {
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
    }
  }

  function drawer(id: string, label: string, icon: ToolIcon) {
    const panel = document.getElementById(id)!;
    panel.hidden = true;
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', label);
    const button = makeButton('toggle-' + id, label, icon);
    button.setAttribute('aria-controls', id);
    button.setAttribute('aria-expanded', 'false');
    drawers.set(panel, button);
    button.onclick = event => {
      const opening = panel.hidden;
      closeDrawers();
      if (!battle.hidden) closeBattle.click();
      panel.hidden = !opening;
      button.setAttribute('aria-expanded', String(opening));
      if (opening && !event.detail) panel.querySelector<HTMLElement>('select:not(:disabled),button:not(:disabled)')?.focus({ preventScroll: true });
    };
    return button;
  }

  const files = drawer('theater-files', '战区', 'map');
  const importTheater = document.createElement('button');
  importTheater.id = 'import-theater';
  importTheater.type = 'button';
  importTheater.textContent = '导入战区';
  importTheater.onclick = () => {
    if (files.getAttribute('aria-expanded') === 'false') files.click();
  };
  bar.append(importTheater);
  drawer('wenyou-garrison-bar', '兵牌', 'units');
  const brush = drawer('wenyou-brush-panel', '画笔', 'brush');
  const tactical = drawer('tactical-toolbar-panel', '标绘', 'frontline');
  battleToggle.title = '战役';
  battleToggle.setAttribute('aria-label', '战役');
  battleToggle.setAttribute('aria-controls', battle.id);
  battleToggle.setAttribute('aria-expanded', 'false');
  battleToggle.innerHTML = toolIcon('battle') + '<span>战役</span>';
  // The original handler owns the battle layer, selection and cancellation logic.
  battleToggle.addEventListener('click', event => {
    if (battle.hidden) return;
    event.stopImmediatePropagation();
    closeBattle.click();
  }, true);
  const pan = makeButton('sandbox-pan', '漫游', 'pan');
  pan.onclick = () => {
    closeDrawers();
    if (!battle.hidden) closeBattle.click();
    document.querySelector<HTMLButtonElement>('#tactical-toolbar-panel [data-mode="pan"]')!.click();
  };
  const fit = makeButton('sandbox-fit', '全图', 'fit');
  fit.onclick = toggleFrame;
  dock.append(pan, fit);

  const syncMode = () => {
    const mode = appStore.interactionMode;
    if (!battle.hidden && mode.startsWith('battle-')) closeDrawers();
    battleToggle.setAttribute('aria-expanded', String(!battle.hidden));
    pan.setAttribute('aria-pressed', String(mode === 'pan'));
    brush.classList.toggle('in-use', /^(brush-|burg-|retouch-)/.test(mode));
    tactical.classList.toggle('in-use', mode.startsWith('tactical-') || mode === 'fieldbattle-paint');
  };
  const syncStatus = () => {
    const message = status.textContent ?? '';
    files.title = '战区 · ' + message;
    status.classList.toggle('urgent', /失败|错误|异常|请导出/.test(message));
    status.classList.toggle('quiet', embedded && appStore.mapData !== null);
    const empty = appStore.mapData === null;
    status.classList.toggle('empty', empty);
    importTheater.hidden = !empty;
    // The embedded host may put its read-only campaign preview beneath the iframe.
    document.body.classList.toggle('embedded-empty', embedded && empty);
  };
  new MutationObserver(syncStatus).observe(status, { childList: true, characterData: true, subtree: true });
  appStore.on('tactical-mode-change', syncMode);
  appStore.on('map:loaded', () => { closeDrawers(); syncMode(); syncStatus(); });
  appStore.on('map:cleared', () => { syncMode(); syncStatus(); });
  syncMode();
  syncStatus();
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || isFieldBattleOwner() || isTextInput(event.target)) return;
    if (document.querySelector('.bp-modal-overlay, #garrison-custom-modal, [role="dialog"]')) return;
    for (const [panel, button] of drawers) {
      if (!panel.hidden) {
        closeDrawers();
        button.focus({ preventScroll: true });
        event.preventDefault();
        return;
      }
    }
  });
}
