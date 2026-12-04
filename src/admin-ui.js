export const portalStyles = `
:root{color-scheme:light dark;--bg:#faf9f6;--card:#fffefb;--muted-bg:#f2f0ea;--ink:#262923;--muted:#5e6359;--line:#d4d4c9;--accent:#20604e;--action:#245a48;--action-text:#fff;--danger:#962d27;font:16px/1.65 system-ui,"Microsoft YaHei",sans-serif}
@media(prefers-color-scheme:dark){:root{--bg:#181b18;--card:#20251f;--muted-bg:#252a24;--ink:#e9e9df;--muted:#b8bcb0;--line:#4b544a;--accent:#9ad0b7;--action:#a4d2bb;--action-text:#152a20;--danger:#ffb3ac}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);padding:clamp(14px,4vw,48px)}
main{max-width:43rem;margin:auto}
main.sign-in{max-width:26rem;margin:clamp(0px,8vh,88px) auto}
.toolbar,.actions{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center}
.toolbar{justify-content:space-between;margin-bottom:clamp(24px,5vw,46px);border-bottom:1px solid var(--line)}
.toolbar nav{display:flex;flex-wrap:wrap;gap:18px}
.toolbar nav a{display:inline-flex;align-items:center;min-height:46px;border-bottom:2px solid transparent;text-decoration:none;color:var(--muted)}
.toolbar [aria-current=page]{border-color:var(--accent);color:var(--ink);font-weight:650}
.toolbar button{background:none;border-color:transparent;color:var(--muted);padding-inline:6px}
h1,h2,p{margin:0 0 12px}
h1{font-size:clamp(1.8rem,5vw,2.45rem);line-height:1.2;letter-spacing:-.025em}
h2{font-size:1.12rem}
.muted,.host{color:var(--muted)}
.host{overflow-wrap:anywhere}
.panel{border:1px solid var(--line);border-radius:8px;background:var(--card);padding:clamp(16px,4vw,26px);margin:20px 0}
button{display:inline-flex;min-height:44px;align-items:center;justify-content:center;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--ink);font:inherit;font-weight:600;padding:8px 14px;cursor:pointer}
.primary{border-color:var(--action);background:var(--action);color:var(--action-text)}
button:disabled{cursor:wait;opacity:.7}
a,summary{color:var(--accent)}
summary{cursor:pointer;font-weight:600;padding-block:6px}
form{margin:0}
.sign-in form{display:grid;gap:12px;margin:20px 0}
.sign-in label{font-weight:650}
input,textarea{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--muted-bg);color:var(--ink);font:inherit}
textarea{min-height:5rem;margin-top:12px;resize:vertical;overflow-wrap:anywhere;font:14px/1.6 ui-monospace,Consolas,monospace}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.disclosure{margin-top:16px}
.feedback{margin:10px 0 0;color:var(--accent)}
.feedback:empty{display:none}
[role=alert]{color:var(--danger)}
.connection-note{padding-top:14px;margin:18px 0 0;border-top:1px solid var(--line);color:var(--muted)}
.metrics{border-top:1px solid var(--line);padding-top:8px}
.metrics h2{margin-top:20px;padding-top:12px}
.metrics p{color:var(--muted);margin-top:10px}
.timings{margin-top:18px;padding-top:14px;border-top:1px solid var(--line)}
dl{margin:14px 0;display:grid;grid-template-columns:minmax(11rem,2fr) minmax(0,3fr);gap:8px 20px}
dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
@media(max-width:550px){dl{grid-template-columns:1fr;gap:0}dd{margin-bottom:10px}.toolbar{margin-bottom:24px}}
`;

export function portalLinkActions() {
  const link = document.getElementById('link');
  const disclosure = document.getElementById('link-disclosure');
  const feedback = document.getElementById('feedback');
  document.getElementById('launch').addEventListener('click', () => {
    location.href = link.value;
  });
  document.getElementById('copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(link.value);
      feedback.textContent = '链接已复制';
    } catch {
      disclosure.open = true;
      link.focus();
      link.select();
      feedback.textContent = '链接已选中，请手动复制';
    }
  });
  addEventListener('pagehide', event => {
    disclosure.open = false;
    feedback.textContent = '';
    if (event.persisted) link.value = link.defaultValue = '';
  });
  addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
}

export function portalCheckAccess() {
  document.getElementById('probe').addEventListener('click', async event => {
    const button = event.currentTarget;
    const result = document.getElementById('probe-result');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    button.disabled = true;
    result.textContent = '正在检查…';
    try {
      const response = await fetch('/admin?probe=1', {
        method: 'HEAD', cache: 'no-store', credentials: 'same-origin',
        mode: 'same-origin', redirect: 'error', signal: controller.signal,
      });
      result.textContent = response.status === 204 ? '这台设备可以访问站点。请回到 Telegram 查看代理状态。' :
        '检查未通过。请重新登录后再试。';
    } catch {
      result.textContent = '暂时无法访问站点。网络恢复后可再试一次。';
    } finally {
      clearTimeout(timer);
      button.disabled = false;
    }
  });
}
