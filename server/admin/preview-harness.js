"use strict";
// Runs inside the admin's launcher preview, after the real launcher scripts. It signs the page in with sample
// data and feeds it the admin's unsaved appearance settings through the launcher's own applyAppearance().
(() => {
  let seeded = false;
  const friends = [
    { username: "aelira", displayName: "Aelira", tag: "Aelira#482913", presence: "online", statusMessage: "", gamePresence: { characterName: "Aelira", level: 80, zone: "Dalaran" } },
    { username: "borin", displayName: "Borin", tag: "Borin#190442", presence: "online", statusMessage: "Raiding tonight", gamePresence: { characterName: "Borin", level: 73, zone: "Howling Fjord" } },
    { username: "cassia", displayName: "Cassia", tag: "Cassia#733081", presence: "away", statusMessage: "", gamePresence: { characterName: "Cassia", level: 41, zone: "Stranglethorn Vale" } },
    { username: "doran", displayName: "Doran", tag: "Doran#258860", presence: "offline", statusMessage: "", gamePresence: null },
  ];

  function seed(message) {
    appState.authenticated = true;
    appState.social = {
      profile: { displayName: "Aelira", presence: "online", statusMessage: "", favoriteCharacter: "" },
      account: { token: "preview", username: "aelira", displayName: "Aelira", apiBase: "" },
      friends: [], conversations: [],
      preferences: { showOnlineFriendsOnly: false, desktopNotifications: true, showCharacterDetails: true },
    };
    const buildNumber = document.getElementById("buildNumber");
    if (buildNumber) buildNumber.textContent = `Launcher ${message.launcherVersion || ""}`.trim();
    const realm = document.getElementById("realmStatusText");
    if (realm) realm.textContent = "Realm online";
    const detail = document.getElementById("realmDetail");
    if (detail) detail.textContent = "12 players online";
    const label = document.getElementById("updateLabel");
    if (label) label.textContent = "Ready to play";
    seeded = true;
  }

  function renderSocial(config) {
    const showCharacters = config.features?.characterPresence !== false;
    appState.accountFeed = {
      me: { displayName: "Aelira", tag: "Aelira#482913", explicitPresence: "online", presence: "online" },
      friends: friends.map((f) => ({ ...f, gamePresence: showCharacters ? f.gamePresence : undefined, note: "", favorite: false, unread: 0, avatarUrl: null })),
      incoming: [{ username: "eldrin", displayName: "Eldrin", tag: "Eldrin#604417", avatarUrl: null }],
      outgoing: [], unread: 0,
    };
    syncAccountGate();
    renderAccountPanel();
    renderSocialPanel();
  }

  window.addEventListener("message", async (event) => {
    if (event.origin !== location.origin || event.data?.type !== "preview") return;
    const message = event.data;
    if (!seeded) seed(message);
    const config = message.config || {};
    renderSocial(config);
    if (Array.isArray(message.news) && message.news.length) renderNews(message.news);
    await applyAppearance(config);
    parent.postMessage({ type: "preview-applied" }, location.origin);
  });
  parent.postMessage({ type: "preview-ready" }, location.origin);
})();
