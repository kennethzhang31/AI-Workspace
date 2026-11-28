const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A self-contained page (no network, no API calls) shown while the engine is unreachable. */
export function offlineUrl(message: string): string {
  const html = `<!doctype html><meta charset="utf-8"><title>AI Workspace</title>
<style>body{font:16px system-ui;margin:0;display:grid;place-items:center;height:100vh;background:#111;color:#eee}
main{max-width:30rem;padding:2rem}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}p{opacity:.8}</style>
<main><h1>Engine not running</h1><p>${escapeHtml(message)}</p>
<button id="start">Start engine</button><button id="retry">Retry</button></main>
<script>
document.getElementById('start').onclick=()=>window.desktop.startEngine();
document.getElementById('retry').onclick=()=>window.desktop.retry();
</script>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
