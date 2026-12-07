"use strict";
const $ = (selector) => document.querySelector(selector);
const labels = {
  archives: "Prepared client archives",
  updates: "Launcher releases",
  addons: "Add-ons",
  media: "Launcher artwork",
  news: "News feed",
  patchnotes: "Patch notes",
  status: "Published realm status",
  community: "Community links",
  updater: "Launcher updater metadata",
  runtime: "Service settings",
};
const state = {
  token: "",
  data: null,
  archives: [],
  assets: [],
  selected: new Set(),
  document: null,
  dirty: false,
  poll: null,
  uploading: false,
  publishing: false,
};
const label = (key) => labels[key] || key.replace("client-", "Client / ");
const bytes = (value) => {
  if (!value) return "0 B";
  const power = Math.min(4, Math.floor(Math.log(value) / Math.log(1024)));
  return `${(value / 1024 ** power).toFixed(power ? 1 : 0)} ${["B", "KiB", "MiB", "GiB", "TiB"][power]}`;
};
function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  return el;
}
let toastTimer;
function toast(message, error = false) {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast${error ? " error" : ""}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(
    () => {
      el.hidden = true;
    },
    error ? 9000 : 4500,
  );
}
async function api(route, options = {}) {
  const response = await fetch(`/api${route}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${state.token}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && state.token) {
    state.token = "";
    $("#shell").hidden = true;
    $("#login").hidden = false;
    $("#loginError").textContent = "Your session ended. Sign in again.";
  }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
const action = (handler) => async (event) => {
  try {
    await handler(event);
  } catch (error) {
    toast(error.message, true);
  }
};
async function confirmAction(title, text) {
  $("#confirmTitle").textContent = title;
  $("#confirmText").textContent = text;
  const dialog = $("#confirmation");
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) =>
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "confirm"),
      { once: true },
    ),
  );
}
async function leaveEditor() {
  return (
    !state.dirty ||
    (await confirmAction(
      "Discard unsaved changes?",
      "Your current document edits have not been saved.",
    ))
  );
}
async function navigate(page) {
  if (!(await leaveEditor())) return;
  state.dirty = false;
  document.querySelectorAll("[data-view]").forEach((el) => {
    el.hidden = el.dataset.view !== page;
  });
  document
    .querySelectorAll("[data-page]")
    .forEach((el) => el.classList.toggle("active", el.dataset.page === page));
  $("#breadcrumb").textContent = {
    bootstrap: "Distribution / Initial client",
    assets: "Storage / Asset library",
    content: "Configuration / Raw documents",
    service: "Configuration / Service settings",
    news: "Content / News",
    patchnotes: "Content / Patch notes",
    addons: "Content / Add-ons",
    launcher: "Content / Launcher releases",
    appearance: "Configuration / Appearance & features",
    users: "Administration / Admins & account",
    audit: "Administration / Audit log",
  }[page];
  if (page === "assets") await loadAssets();
  if (page === "content") await loadDocument();
  if (page === "service") await loadRuntime();
  if (window.managerPages?.[page]) await window.managerPages[page]();
}
document.querySelectorAll("[data-page]").forEach((el) =>
  el.addEventListener(
    "click",
    action(() => navigate(el.dataset.page)),
  ),
);

function channelConfig() {
  return state.data.channels.find((c) => c.channel === $("#channel").value);
}
function renderSummary() {
  const target = $("#bootstrapSummary");
  target.replaceChildren();
  const bootstrap = channelConfig()?.bootstrap;
  const info = node("div");
  info.append(
    node(
      "h2",
      bootstrap
        ? "Archive delivery enabled"
        : "No initial archive set published",
    ),
  );
  if (bootstrap) {
    const parts = bootstrap.archives.flatMap((a) => a.parts);
    info.append(
      node(
        "p",
        `${bootstrap.archives.length} archive sets · ${parts.length} files · ${bytes(parts.reduce((s, p) => s + p.size, 0))}`,
      ),
    );
    info.append(
      node(
        "div",
        `Published ${new Date(bootstrap.version).toLocaleString()} · ${bootstrap.parallelDownloads} concurrent downloads`,
        "release-meta",
      ),
    );
    $("#parallel").value = String(bootstrap.parallelDownloads);
    const disable = node("button", "Disable archive delivery");
    disable.addEventListener(
      "click",
      action(async () => {
        if (
          !(await confirmAction(
            "Disable initial archives?",
            "New installations will use individual files from the hashed manifest. Existing updates are unaffected.",
          ))
        )
          return;
        await api(`/bootstrap/${$("#channel").value}`, { method: "DELETE" });
        await refresh();
      }),
    );
    target.append(info, disable);
  } else {
    info.append(
      node(
        "p",
        "New installations currently use the hashed file manifest. Select prepared archives below to enable faster initial delivery.",
      ),
    );
    target.append(info);
  }
}
function renderTable(target, files, selectable = false) {
  target.replaceChildren();
  if (!files.length) {
    const row = node("tr");
    const cell = node("td", "No files found in this location.", "empty");
    cell.colSpan = selectable ? 4 : 3;
    row.append(cell);
    target.append(row);
    return;
  }
  for (const file of files) {
    const row = node("tr");
    if (selectable) {
      const cell = node("td", null, "check");
      const input = node("input");
      input.type = "checkbox";
      input.checked = state.selected.has(file.path);
      input.setAttribute("aria-label", `Select ${file.path}`);
      input.addEventListener("change", () => {
        input.checked
          ? state.selected.add(file.path)
          : state.selected.delete(file.path);
        syncSelection();
      });
      cell.append(input);
      row.append(cell);
    }
    row.append(
      node("td", file.path, "file-name"),
      node("td", bytes(file.size)),
      node("td", new Date(file.modified).toLocaleString()),
    );
    target.append(row);
  }
}
function visibleArchives() {
  const search = $("#archiveSearch").value.toLowerCase();
  return state.archives.filter((f) => f.path.toLowerCase().includes(search));
}
function syncSelection() {
  $("#selectionCount").textContent =
    `${state.selected.size} selected · ${bytes(state.archives.filter((f) => state.selected.has(f.path)).reduce((sum, f) => sum + f.size, 0))}`;
  $("#publish").disabled =
    !state.selected.size || state.uploading || state.publishing;
  const files = visibleArchives();
  $("#selectAll").checked =
    !!files.length && files.every((f) => state.selected.has(f.path));
  $("#selectAll").indeterminate =
    files.some((f) => state.selected.has(f.path)) && !$("#selectAll").checked;
}
async function loadArchives() {
  const result = await api("/assets/archives");
  state.archives = result.files;
  state.selected = new Set(
    [...state.selected].filter((name) =>
      state.archives.some((f) => f.path === name),
    ),
  );
  renderTable($("#archives"), visibleArchives(), true);
  syncSelection();
}
$("#archiveSearch").addEventListener("input", () => {
  renderTable($("#archives"), visibleArchives(), true);
  syncSelection();
});
$("#selectAll").addEventListener("change", () => {
  visibleArchives().forEach((f) =>
    $("#selectAll").checked
      ? state.selected.add(f.path)
      : state.selected.delete(f.path),
  );
  renderTable($("#archives"), visibleArchives(), true);
  syncSelection();
});
$("#channel").addEventListener(
  "change",
  action(async () => {
    state.selected.clear();
    renderSummary();
    renderTable($("#archives"), visibleArchives(), true);
    syncSelection();
  }),
);
$("#publish").addEventListener(
  "click",
  action(async () => {
    if (
      !(await confirmAction(
        `Publish initial client for ${$("#channel").value}?`,
        `${state.selected.size} selected files will be copied, hashed and published. Select all volumes of each split archive. The current selection remains live until publishing succeeds.`,
      ))
    )
      return;
    await api(`/bootstrap/${$("#channel").value}`, {
      method: "POST",
      body: JSON.stringify({
        files: [...state.selected],
        parallelDownloads: Number($("#parallel").value),
      }),
    });
    await pollJob();
  }),
);
$("#goUpload").addEventListener(
  "click",
  action(async () => {
    $("#area").value = "archives";
    await navigate("assets");
  }),
);
async function loadAssets() {
  const result = await api(`/assets/${$("#area").value}`);
  state.assets = result.files;
  $("#assetRoot").textContent = state.data.areas[$("#area").value];
  $("#assetNote").textContent = result.truncated
    ? "Showing the first 5,000 files. Use subfolders to keep inventories manageable."
    : `${result.files.length} files. Artwork is served under /media/. Rebuild the manifest after changing client files.`;
  renderAssets();
}
function renderAssets() {
  const search = $("#assetSearch").value.toLowerCase();
  renderTable(
    $("#assetRows"),
    state.assets.filter((f) => f.path.toLowerCase().includes(search)),
  );
}
$("#area").addEventListener("change", action(loadAssets));
$("#assetSearch").addEventListener("input", renderAssets);
function uploadFile(file, folder, replace) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const name = folder ? `${folder}/${file.name}` : file.name;
    request.open(
      "PUT",
      `/api/assets/${$("#area").value}?path=${encodeURIComponent(name)}&replace=${replace}`,
    );
    request.setRequestHeader("Authorization", `Bearer ${state.token}`);
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.upload.onprogress = (event) => {
      $("#uploadProgress").value = event.lengthComputable
        ? (event.loaded / event.total) * 100
        : 0;
      $("#uploadStatus").textContent =
        `${file.name} · ${bytes(event.loaded)} / ${bytes(file.size)}`;
    };
    request.onerror = () =>
      reject(
        new Error(
          "Upload interrupted. The published asset has not been replaced.",
        ),
      );
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) resolve();
      else {
        let error;
        try {
          error = JSON.parse(request.responseText).error;
        } catch {}
        reject(new Error(error || `Upload failed: HTTP ${request.status}`));
      }
    };
    request.send(file);
  });
}
$("#upload").addEventListener(
  "click",
  action(async () => {
    const files = [...$("#uploadFiles").files];
    if (!files.length) throw new Error("Select files to upload.");
    const replace = $("#replace").checked;
    const area = $("#area").value;
    if (
      replace &&
      !(await confirmAction(
        "Replace existing assets?",
        "Files with matching names will be overwritten. For launcher updates, upload signed release files before changing updater metadata.",
      ))
    )
      return;
    state.uploading = true;
    $("#upload").disabled = true;
    $("#area").disabled = true;
    $("#uploadProgress").hidden = false;
    syncSelection();
    try {
      for (const file of files)
        await uploadFile(
          file,
          $("#uploadFolder").value.trim().replace(/\/$/, ""),
          replace,
        );
      $("#uploadStatus").textContent =
        `${files.length} files uploaded to ${label(area)}.`;
      $("#uploadFiles").value = "";
      await loadAssets();
      await loadArchives();
    } finally {
      state.uploading = false;
      $("#upload").disabled = false;
      $("#area").disabled = false;
      syncSelection();
    }
  }),
);

async function loadDocument() {
  const id = $("#document").value;
  state.document = await api(`/documents/${id}`);
  $("#editor").value =
    state.document.text || (state.document.kind === "json" ? "{}" : "");
  state.dirty = false;
  $("#documentKind").textContent =
    state.document.kind === "json" ? "JSON document" : "Markdown document";
  $("#formatDocument").hidden = state.document.kind !== "json";
  $("#documentHelp").textContent =
    {
      news: "News stories appear on the launcher home page and News tab. Use an items array containing id, title, date, body and optional image / url.",
      patchnotes:
        "Use ## Title | YYYY-MM-DD | Tag for each release. Newest entries should come first.",
      updater:
        "Publish signed installer files first. Metadata must reference the matching version, URL and signature. Saving this document can release a launcher update to players.",
      addons:
        "The catalog controls available and required add-ons. Upload each archive before publishing its URL and SHA-256.",
      status: "Published status fields supplement the CDN’s live realm check.",
      community:
        "Edit the community links and social snapshot shown in the launcher.",
    }[id] ||
    "Changes are written to the CDN content file and read on subsequent requests.";
  previewDocument();
}
let previousDocument = "";
$("#document").addEventListener(
  "change",
  action(async () => {
    if (!(await leaveEditor())) {
      $("#document").value = previousDocument;
      return;
    }
    await loadDocument();
    previousDocument = $("#document").value;
  }),
);
$("#editor").addEventListener("input", () => {
  state.dirty = true;
  previewDocument();
});
$("#formatDocument").addEventListener(
  "click",
  action(() => {
    $("#editor").value = JSON.stringify(
      JSON.parse($("#editor").value),
      null,
      2,
    );
    state.dirty = true;
    previewDocument();
  }),
);
function previewDocument() {
  const preview = $("#documentPreview");
  preview.replaceChildren();
  const text = $("#editor").value;
  if (state.document?.kind === "json") {
    try {
      const data = JSON.parse(text);
      const items = Array.isArray(data) ? data : data.items;
      if ($("#document").value === "news" && Array.isArray(items)) {
        for (const item of items) {
          const article = node("article");
          article.append(
            node("time", item.date || ""),
            node("h3", item.title || "Untitled"),
            node("p", item.body || ""),
          );
          preview.append(article);
        }
        if (!items.length)
          preview.append(node("p", "No stories in this feed."));
      } else preview.append(node("pre", JSON.stringify(data, null, 2)));
    } catch (error) {
      preview.append(node("p", `Invalid JSON: ${error.message}`));
    }
  } else {
    for (const line of text.split("\n")) {
      const heading = line.match(/^(#{1,4})\s+(.+)$/);
      preview.append(node(heading ? "h3" : "p", heading ? heading[2] : line));
    }
  }
}
$("#saveDocument").addEventListener(
  "click",
  action(async () => {
    if (
      $("#document").value === "updater" &&
      !(await confirmAction(
        "Publish launcher update metadata?",
        "Players may receive this launcher update immediately. Verify the matching signed installer is already uploaded.",
      ))
    )
      return;
    await api(`/documents/${$("#document").value}`, {
      method: "PUT",
      body: JSON.stringify({
        text: $("#editor").value,
        revision: state.document.revision,
      }),
    });
    await loadDocument();
    toast("Content saved. The previous version was backed up.");
  }),
);
let runtimeDocument;
const runtimeFields = {
  PORT: "#runtimePort",
  REALM_HOST: "#runtimeRealm",
  REALM_PORT: "#runtimeRealmPort",
  CLIENT_CHANNEL: "#runtimeChannel",
  CLIENT_CHANNELS: "#runtimeChannels",
};
async function loadRuntime() {
  runtimeDocument = await api("/documents/runtime");
  const values = JSON.parse(runtimeDocument.text || "{}");
  for (const [key, selector] of Object.entries(runtimeFields))
    $(selector).value = values[key] || state.data.activeSettings?.[key] || "";
}
$("#runtimeForm").addEventListener(
  "submit",
  action(async (event) => {
    event.preventDefault();
    const values = {};
    for (const [key, selector] of Object.entries(runtimeFields))
      if ($(selector).value.trim()) values[key] = $(selector).value.trim();
    await api("/documents/runtime", {
      method: "PUT",
      body: JSON.stringify({
        text: JSON.stringify(values, null, 2),
        revision: runtimeDocument.revision,
      }),
    });
    await loadRuntime();
    toast("Service settings saved. Restart the CDN to apply them.");
  }),
);
$("#rebuild").addEventListener(
  "click",
  action(async () => {
    if (
      !(await confirmAction(
        "Rebuild client manifest?",
        `Re-hash the expanded client for ${$("#channel").value}? This may take time for a large client.`,
      ))
    )
      return;
    await api(`/rebuild/${$("#channel").value}`, { method: "POST" });
    await pollJob();
  }),
);
function renderService() {
  const paths = $("#paths");
  paths.replaceChildren();
  for (const [key, value] of Object.entries(state.data.areas))
    paths.append(node("dt", label(key)), node("dd", value));
  const statuses = $("#channelStatus");
  statuses.replaceChildren();
  for (const item of state.data.channels) {
    const row = node("div", null, "channel-row");
    row.append(
      node("strong", item.channel),
      node(
        "span",
        `Manifest: ${item.progress?.state || "idle"} · Initial archives: ${item.bootstrap ? "enabled" : "disabled"}`,
      ),
    );
    statuses.append(row);
  }
}
async function pollJob() {
  clearTimeout(state.poll);
  const data = await api("/state");
  state.data = data;
  const job = data.job;
  state.publishing = job.state === "running";
  syncSelection();
  $("#job").hidden = job.state === "idle";
  $("#jobTitle").textContent =
    {
      running: "Publishing",
      complete: "Complete",
      failed: "Publishing failed",
    }[job.state] || "";
  $("#jobText").textContent = job.message;
  $("#jobProgress").max = job.total || 1;
  $("#jobProgress").value = job.done;
  if (state.publishing)
    state.poll = setTimeout(() => {
      pollJob().catch((error) => toast(error.message, true));
    }, 2000);
  else {
    renderSummary();
    renderService();
  }
}
async function refresh() {
  state.data = await api("/state");
  renderSummary();
  renderService();
  await loadArchives();
  await pollJob();
}
$("#refresh").addEventListener(
  "click",
  action(async () => {
    await refresh();
    if (!$("[data-view=assets]").hidden) await loadAssets();
  }),
);
async function enter(session) {
  state.token = session.token;
  state.user = session.user;
  state.data = await api("/state");
  $("#channel").replaceChildren(
    ...state.data.channels.map((c) => {
      const option = node("option", c.channel);
      option.value = c.channel;
      return option;
    }),
  );
  $("#area").replaceChildren(
    ...Object.keys(state.data.areas).map((key) => {
      const option = node("option", label(key));
      option.value = key;
      return option;
    }),
  );
  $("#document").replaceChildren(
    ...state.data.documents
      .filter((d) => d.id !== "runtime")
      .map((d) => {
        const option = node("option", label(d.id));
        option.value = d.id;
        return option;
      }),
  );
  previousDocument = $("#document").value;
  document.querySelectorAll("nav [data-cap]").forEach((el) => {
    el.hidden = !state.user.capabilities.includes(el.dataset.cap);
  });
  $("#connection").textContent = `${state.user.name} · ${state.user.role}`;
  await refresh();
  $("#login").hidden = true;
  $("#shell").hidden = false;
  await navigate("news");
}
async function postJson(route, body) {
  const response = await fetch(route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
$("#loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#loginError").textContent = "";
  try {
    const session = await postJson("/api/auth/login", {
      name: $("#userName").value.trim(),
      password: $("#password").value,
    });
    $("#password").value = "";
    await enter(session);
  } catch (error) {
    state.token = "";
    $("#loginError").textContent = error.message;
  }
});
$("#setupForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#setupError").textContent = "";
  try {
    const session = await postJson("/api/auth/setup", {
      token: $("#setupToken").value.trim(),
      name: $("#setupName").value.trim(),
      password: $("#setupPassword").value,
    });
    $("#setupToken").value = "";
    $("#setupPassword").value = "";
    $("#setupForm").hidden = true;
    $("#loginForm").hidden = false;
    await enter(session);
  } catch (error) {
    state.token = "";
    $("#setupError").textContent = error.message;
  }
});
fetch("/api/auth/status")
  .then((r) => r.json())
  .then((status) => {
    $("#setupForm").hidden = !status.setup;
    $("#loginForm").hidden = status.setup;
  })
  .catch(() => {});
$("#signOut").addEventListener("click", () => {
  if (state.uploading || state.publishing) {
    toast("Wait for the current operation to finish.");
    return;
  }
  fetch("/api/auth/logout", {
    method: "POST",
    headers: { Authorization: `Bearer ${state.token}` },
  }).catch(() => {});
  state.token = "";
  clearTimeout(state.poll);
  $("#shell").hidden = true;
  $("#login").hidden = false;
});
window.addEventListener("beforeunload", (event) => {
  if (state.dirty || state.uploading) {
    event.preventDefault();
    event.returnValue = "";
  }
});
