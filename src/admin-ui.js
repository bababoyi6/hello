export const portalStyles = `
:root {
  color-scheme: dark;
  --canvas: #151517;
  --surface: #222225;
  --ink: #f2f2f5;
  --muted: #b8b8c1;
  --line: #3a3a40;
  --field: #19191c;
  --accent: #8fc3ff;
  --accent-hover: #b0d5ff;
  --on-accent: #11243a;
  --danger: #ffaca5;
  font: 16px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: clamp(36px, 10vh, 106px) clamp(18px, 5vw, 54px) 44px;
  background: var(--canvas);
  color: var(--ink);
}
main { max-width: 50rem; margin-inline: auto; }
h1, h2, p, form { margin: 0; }
h1 { font-size: clamp(1.65rem, 4vw, 2.18rem); font-weight: 680; line-height: 1.22; letter-spacing: -.03em; }
h2 { font-size: 1rem; font-weight: 600; line-height: 1.45; }
a { color: var(--accent); }
.toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 24px; }
.identity { min-width: 0; }
.host { margin-top: 5px; color: var(--muted); overflow-wrap: anywhere; }
.settings, .sign-in-card { background: var(--surface); border-radius: 24px; }
.settings {
  display: grid;
  grid-template-columns: minmax(7rem, 1fr) minmax(0, 4.2fr);
  gap: 22px;
  padding: 25px clamp(18px, 4vw, 32px);
}
.proxy-heading { padding-top: 12px; }
.link-field {
  display: block;
  padding: 12px 15px;
  border-radius: 13px;
  background: var(--field);
  color: var(--ink);
  font: .9375rem/1.6 ui-monospace, "SFMono-Regular", Consolas, monospace;
  overflow-wrap: anywhere;
  user-select: text;
  cursor: text;
}
.link-actions { display: flex; align-items: center; gap: 12px; margin-top: 10px; }
.link-note, .host { font-size: .875rem; }
.link-note { color: var(--muted); }
.link-note[data-result] { color: var(--accent); }
button {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 8px 16px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-size: .875rem;
  font-weight: 600;
  white-space: nowrap;
  text-decoration: none;
  cursor: pointer;
  transition: color 140ms ease, background-color 140ms ease, border-color 140ms ease;
}
button:hover { background-color: var(--field); }
.primary { color: var(--on-accent); background: var(--accent); }
.primary:hover { background: var(--accent-hover); }
.logout { border-color: var(--line); color: var(--muted); }
.sign-in { max-width: 24rem; margin-top: clamp(12px, 6vh, 52px); }
.sign-in-card { padding: clamp(22px, 5vw, 33px); }
.sign-in form { display: grid; gap: 9px; margin-top: 26px; }
.sign-in h1 { font-size: 1.8rem; }
.sign-in label { font-size: .9375rem; font-weight: 600; }
.sign-in button { margin-top: 5px; }
.home-link { display: inline-flex; align-items: center; min-height: 44px; margin-top: 14px; color: var(--muted); font-size: .875rem; text-underline-offset: 4px; }
input {
  width: 100%;
  min-height: 44px;
  padding: 10px 13px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--field);
  color: var(--ink);
  font: inherit;
}
input[aria-invalid=true] { border-color: var(--danger); }
[role=alert] { color: var(--danger); font-size: .875rem; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
@media (max-width: 600px) {
  body { padding-top: 36px; }
  .toolbar { margin-bottom: 19px; }
  .settings, .sign-in-card { border-radius: 20px; }
  .settings { grid-template-columns: 1fr; gap: 10px; padding-block: 18px; }
  .proxy-heading { padding-top: 0; }
  .link-field { padding-inline: 12px; }
}
@media (prefers-reduced-motion: reduce) {
  button { transition: none; }
}
`;

export function portalLinkActions() {
  const link = document.getElementById('link');
  const feedback = document.getElementById('feedback');
  const copy = document.getElementById('copy');
  // Count from navigation start so transport time cannot extend the display.
  const limit = Number(link.dataset.ttl) * 1000;
  function expire() {
    conceal();
    feedback.textContent = '登录已过期，请刷新页面重新登录。';
  }
  setTimeout(expire, Math.max(0, limit - performance.now()));
  copy.addEventListener('click', async () => {
    if (copy.disabled || document.hidden) return;
    if (performance.now() >= limit) return expire();
    try {
      await navigator.clipboard.writeText(link.textContent);
      if (copy.disabled) return;
      feedback.textContent = '链接已复制';
    } catch {
      if (copy.disabled) return;
      link.focus();
      const selection = window.getSelection();
      if (!selection) {
        feedback.textContent = '请选中链接后手动复制';
        return;
      }
      const range = document.createRange();
      range.selectNodeContents(link);
      selection.removeAllRanges();
      selection.addRange(range);
      feedback.textContent = '链接已选中，请手动复制';
    } finally {
      feedback.dataset.result = '';
    }
  });
  function conceal() {
    copy.disabled = true;
    link.textContent = '';
    feedback.textContent = '';
  }
  let reloading = false;
  function refresh() {
    if (!copy.disabled || document.hidden || reloading) return;
    reloading = true;
    location.reload();
  }
  addEventListener('pagehide', conceal);
  addEventListener('pageshow', event => {
    if (event.persisted) refresh();
  });
  addEventListener('visibilitychange', () => document.hidden ? conceal() : refresh());
  if (document.hidden) conceal();
}
