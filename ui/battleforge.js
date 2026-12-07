(() => {
  const byId = (id) => document.getElementById(id);
  const dialog = byId('gameLibraryDialog');
  const allGames = byId('allGamesButton');
  const authEntry = byId('authBattleforge');
  const authButton = byId('authBattleforgeButton');
  const button = byId('battleforgeDownloadButton');
  const status = byId('battleforgeDownloadStatus');
  const progress = byId('battleforgeDownloadProgress');
  const api = window.__TAURI__;
  let available = false;
  let installed = null;
  let active = false;

  const formatSize = (size) => size >= 2 ** 30
    ? `${(size / 2 ** 30).toFixed(2)} GiB`
    : `${(size / 2 ** 20).toFixed(1)} MiB`;

  function setInstalled(version) {
    installed = version;
    button.textContent = 'Play';
    button.hidden = false;
    status.textContent = `Battleforge ${version} installed. Ready to play.`;
  }

  allGames.addEventListener('click', () => {
    if (available || installed) dialog.showModal();
    else byId('esteriaTabButton').click();
  });
  authButton.addEventListener('click', () => {
    if (available || installed) dialog.showModal();
  });
  byId('gameLibraryEsteria').addEventListener('click', () => {
    dialog.close();
    byId('esteriaTabButton').click();
  });

  if (!api?.core?.invoke || !api?.event?.listen) return;

  async function init() {
    await api.event.listen('battleforge-stage-progress', ({ payload }) => {
      if (!active) return;
      if (payload.phase === 'installing') {
        progress.removeAttribute('value');
        status.textContent = 'Installing Battleforge. Setup will show its progress.';
      } else {
        progress.max = payload.total;
        progress.value = payload.done;
        status.textContent = payload.phase === 'checking'
          ? `Verifying ${payload.name}…`
          : `Downloading ${formatSize(payload.done)} of ${formatSize(payload.total)}…`;
      }
    });
    const version = await api.core.invoke('battleforge_installed').catch((error) => {
      console.warn('Could not check for an installed copy of Battleforge:', error);
      return null;
    });
    if (version) {
      setInstalled(version);
    } else {
      try {
        const entry = await api.core.invoke('battleforge_offer');
        if (!entry) return;
        status.textContent = `Version ${entry.version} · ${formatSize(entry.bytes)} download`;
      } catch (error) {
        status.textContent = 'Could not reach or verify the Battleforge download. Try Install again in a moment.';
        console.warn('Battleforge offer unavailable:', error);
      }
      button.hidden = false;
      available = true;
    }
    allGames.title = 'Open game library';
    authEntry.hidden = false;
  }

  button.addEventListener('click', async () => {
    if ((!available && !installed) || active) return;
    active = true;
    button.disabled = true;
    try {
      if (installed) {
        await api.core.invoke('play_battleforge');
        dialog.close();
      } else {
        progress.hidden = false;
        progress.removeAttribute('value');
        status.textContent = 'Checking installer files…';
        setInstalled(await api.core.invoke('install_battleforge'));
      }
    } catch (error) {
      status.textContent = String(error);
      if (!installed) button.textContent = 'Retry Install';
    } finally {
      active = false;
      button.disabled = false;
      progress.hidden = true;
    }
  });

  init().catch((error) => console.warn('Battleforge delivery unavailable:', error));
})();
