// The bundled page shown when the Crewbot server can't be reached, or from the tray's "Server address…".
const q = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const offline = q.get('reason') !== 'settings';
$('title').textContent = offline ? 'Can’t reach Crewbot' : 'Server address';
$('lead').textContent = offline ? 'Check your internet connection, or the server address below.' : 'The Crewbot server this app connects to.';
$('detail').textContent = offline ? (q.get('detail') || '') : '';
$('retry').style.display = offline ? '' : 'none';
window.crewbotSetup.get().then((s) => { if (!s) return; $('url').value = s.serverUrl; $('version').textContent = `Version ${s.version}`; });
$('retry').addEventListener('click', () => window.crewbotSetup.retry());
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('error').textContent = '';
  try { await window.crewbotSetup.save($('url').value); } catch (err) { $('error').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); }
});
