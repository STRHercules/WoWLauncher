"use strict";
// Content, settings, users and audit pages. Loaded after admin.js, which provides $, api, node, toast,
// confirmAction, action, bytes and state.
(() => {
  const can = (capability) => !!state.user?.capabilities.includes(capability);

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === "class") el.className = value;
      else if (key === "text") el.textContent = value;
      else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
      else if (key === "value") el.value = value;
      else if (key === "checked") el.checked = value;
      else el.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children.flat())
      if (child != null && child !== false) el.append(child.nodeType ? child : document.createTextNode(String(child)));
    return el;
  }
  const field = (label, input, hint) =>
    h("label", { class: "field" }, h("span", { text: label }), input, hint ? h("small", { text: hint }) : null);
  const badge = (text, kind) => h("span", { class: `badge ${kind || ""}`, text });
  const when = (iso) => (iso ? new Date(iso).toLocaleString() : "—");
  const clear = (el) => el.replaceChildren();
  const root = (id) => $(`#${id}Root`);
  const actions = (id) => $(`#${id}Actions`);
  const run = (button, work) =>
    action(async () => {
      button.disabled = true;
      try {
        await work();
      } finally {
        button.disabled = false;
      }
    });

  // ---- shared: history drawer -------------------------------------------
  async function showHistory(kind, title, reload) {
    const { versions } = await api(`/history/${kind}`);
    const dialog = $("#historyDialog");
    const body = $("#historyBody");
    $("#historyTitle").textContent = `${title} — earlier versions`;
    clear(body);
    if (!versions.length) body.append(h("p", { class: "empty", text: "No earlier versions yet. One is saved every time this content changes." }));
    for (const v of versions) {
      const preview = h("pre", { class: "history-preview", hidden: true });
      const view = h("button", { text: "View", onclick: action(async () => {
        if (preview.hidden) preview.textContent = (await api(`/history/${kind}/${v.version}`)).text.slice(0, 6000);
        preview.hidden = !preview.hidden;
      }) });
      const restore = h("button", { text: "Restore", onclick: action(async () => {
        if (!(await confirmAction("Restore this version?", `The current content is saved first, then replaced by the version from ${v.version.replace("T", " ").replace(/-(\d\d)-(\d\d)-(\d+)Z$/, ":$1:$2")}.`))) return;
        await api(`/history/${kind}/${v.version}/restore`, { method: "POST" });
        dialog.close();
        toast("Version restored.");
        await reload();
      }) });
      if (!can(kind === "launcher" ? "launcher.publish" : kind === "settings" ? "settings.write" : kind === "addons-catalog" ? "addons.write" : "content.write")) restore.disabled = true;
      body.append(h("div", { class: "history-row" }, h("strong", { text: v.version.replace("T", " ").replace(/-(\d\d)-(\d\d)-(\d+)Z$/, ":$1:$2 UTC") }), h("span", { text: bytes(v.size) }), view, restore), preview);
    }
    dialog.showModal();
  }
  const historyButton = (kind, title, reload) => h("button", { text: "History", onclick: action(() => showHistory(kind, title, reload)) });

  // ---- News -------------------------------------------------------------
  let newsItems = [];
  const statusBadge = (s) => badge(s, s === "published" ? "ok" : s === "scheduled" ? "warn" : "");
  async function loadNewsPage() {
    newsItems = (await api("/news")).items;
    renderNewsList();
  }
  function renderNewsList() {
    const target = root("news");
    clear(target);
    const bar = actions("news");
    clear(bar);
    bar.append(historyButton("news", "News", loadNewsPage), h("button", { class: "primary", text: "New story", disabled: !can("content.write"), onclick: () => newsEditor(null) }));
    if (!newsItems.length) target.append(h("p", { class: "notice", text: "No stories yet. Create one to show it on the launcher home page." }));
    const rows = newsItems.map((item) => h("tr", {},
      h("td", { class: "file-name" }, item.pinned ? h("span", { title: "Pinned", text: "📌 " }) : null, item.title),
      h("td", { text: item.category }), h("td", {}, statusBadge(item.status)),
      h("td", { text: item.status === "scheduled" ? when(item.publishAt) : when(item.publishedAt) }),
      h("td", { class: "row-actions" },
        h("button", { text: "Edit", onclick: () => newsEditor(item) }),
        h("button", { text: "Delete", disabled: !can("content.write"), onclick: action(async () => {
          if (!(await confirmAction("Delete this story?", `"${item.title}" will be removed from the launcher. The previous list is kept in History.`))) return;
          await api(`/news/${encodeURIComponent(item.id)}`, { method: "DELETE" });
          await loadNewsPage();
        }) }))));
    if (rows.length) target.append(h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", { text: "Story" }), h("th", { text: "Category" }), h("th", { text: "Status" }), h("th", { text: "Date" }), h("th", {}))), h("tbody", {}, rows))));
  }
  function newsEditor(item) {
    const target = root("news");
    clear(target);
    clear(actions("news"));
    const isNew = !item;
    const f = {
      title: h("input", { value: item?.title || "", maxlength: 200, required: true }),
      category: h("input", { value: item?.category || "News", maxlength: 40 }),
      status: h("select", {}, ["draft", "published", "scheduled"].map((s) => h("option", { value: s, text: s[0].toUpperCase() + s.slice(1), selected: (item?.status || "published") === s }))),
      publishAt: h("input", { type: "datetime-local", value: item?.publishAt ? new Date(new Date(item.publishAt) - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "" }),
      pinned: h("input", { type: "checkbox", checked: !!item?.pinned }),
      summary: h("textarea", { rows: 2, maxlength: 400 }),
      body: h("textarea", { rows: 14, maxlength: 20000, spellcheck: "true" }),
      image: h("input", { value: item?.imageUrl || item?.image || "", placeholder: "https://… or /media/picture.png" }),
      url: h("input", { value: item?.url || "", placeholder: "Optional “Read more” link" }),
    };
    f.summary.value = item?.summary || "";
    f.body.value = item?.body || "";
    const schedule = field("Publish at", f.publishAt, "Local time. The story goes live automatically.");
    const sync = () => { schedule.hidden = f.status.value !== "scheduled"; };
    f.status.addEventListener("change", sync);
    sync();
    const preview = h("article", { class: "news-preview" });
    const paint = () => {
      clear(preview);
      if (f.image.value) preview.append(h("img", { src: f.image.value, alt: "", class: "news-image" }));
      preview.append(h("small", { text: f.category.value }), h("h3", { text: f.title.value || "Untitled story" }), h("p", { class: "lead", text: f.summary.value }));
      for (const para of f.body.value.split(/\n{2,}/)) if (para.trim()) preview.append(h("p", { text: para.trim() }));
    };
    for (const input of [f.title, f.category, f.summary, f.body, f.image]) input.addEventListener("input", paint);
    paint();
    const save = h("button", { class: "primary", text: isNew ? "Create story" : "Save story", disabled: !can("content.write") });
    save.addEventListener("click", run(save, async () => {
      const payload = { title: f.title.value, category: f.category.value, status: f.status.value, publishAt: f.publishAt.value ? new Date(f.publishAt.value).toISOString() : "",
        pinned: f.pinned.checked, summary: f.summary.value, body: f.body.value, imageUrl: f.image.value, url: f.url.value, publishedAt: item?.publishedAt };
      await api(isNew ? "/news" : `/news/${encodeURIComponent(item.id)}`, { method: isNew ? "POST" : "PUT", body: JSON.stringify(payload) });
      toast(f.status.value === "published" ? "Story saved and live." : "Story saved.");
      await loadNewsPage();
    }));
    target.append(h("div", { class: "editor-layout" },
      h("div", { class: "form-stack" }, field("Title", f.title), h("div", { class: "form-row" }, field("Category", f.category), field("Status", f.status), field("Pinned", h("label", { class: "checkbox" }, f.pinned, "Keep at the top"))), schedule,
        field("Summary", f.summary, "Shown on the home page card."), field("Story", f.body, "Separate paragraphs with a blank line."), h("div", { class: "form-row" }, field("Image", f.image), field("Link", f.url)),
        h("div", { class: "dialog-actions left" }, save, h("button", { text: "Cancel", onclick: () => loadNewsPage() }))),
      h("div", { class: "preview" }, h("h2", { text: "Preview" }), preview)));
  }

  // ---- Patch notes ------------------------------------------------------
  let patch = null;
  let previewListener = null;
  async function loadPatchPage() {
    patch = await api("/patchnotes");
    renderPatch();
  }
  function renderPatch() {
    const target = root("patchnotes");
    clear(target);
    const bar = actions("patchnotes");
    clear(bar);
    const save = h("button", { class: "primary", text: "Save patch notes", disabled: !can("content.write") });
    save.addEventListener("click", run(save, async () => {
      await api("/patchnotes", { method: "PUT", body: JSON.stringify({ header: patch.header, entries: patch.entries, revision: patch.revision }) });
      toast("Patch notes saved. The launcher shows them the next time they open.");
      await loadPatchPage();
    }));
    bar.append(historyButton("patchnotes", "Patch notes", loadPatchPage), h("button", { text: "Add release", disabled: !can("content.write"), onclick: () => {
      patch.entries.unshift({ title: "", date: new Date().toISOString().slice(0, 10), tag: "Content", body: "" });
      renderPatch();
    } }), save);
    if (!patch.entries.length) target.append(h("p", { class: "notice", text: "No releases yet. Add one to start the list; newest goes first." }));
    patch.entries.forEach((entry, index) => {
      const title = h("input", { value: entry.title, placeholder: "Release title, e.g. 0.9.0", maxlength: 120 });
      const date = h("input", { type: "date", value: entry.date });
      const tag = h("select", {}, ["", "Feature", "Content", "Fix", "Server", "Launcher", "Hotfix"].map((t) => h("option", { value: t, text: t || "No tag", selected: entry.tag === t })));
      if (entry.tag && !["Feature", "Content", "Fix", "Server", "Launcher", "Hotfix"].includes(entry.tag)) tag.append(h("option", { value: entry.tag, text: entry.tag, selected: true }));
      const body = h("textarea", { rows: 8, spellcheck: "true" });
      body.value = entry.body;
      title.addEventListener("input", () => (entry.title = title.value));
      date.addEventListener("input", () => (entry.date = date.value));
      tag.addEventListener("change", () => (entry.tag = tag.value));
      body.addEventListener("input", () => (entry.body = body.value));
      const move = (delta) => () => {
        const j = index + delta;
        if (j < 0 || j >= patch.entries.length) return;
        [patch.entries[index], patch.entries[j]] = [patch.entries[j], patch.entries[index]];
        renderPatch();
      };
      target.append(h("section", { class: "card" },
        h("div", { class: "form-row" }, field("Title", title), field("Date", date), field("Tag", tag)),
        field("Notes (Markdown)", body, "**bold**, - lists, [links](https://…), ### sub-headings"),
        h("div", { class: "row-actions" }, h("button", { text: "↑ Move up", disabled: index === 0, onclick: move(-1) }), h("button", { text: "↓ Move down", disabled: index === patch.entries.length - 1, onclick: move(1) }),
          h("button", { text: "Remove", onclick: action(async () => {
            if (!(await confirmAction("Remove this release?", "It disappears when you save. Earlier saved versions stay in History."))) return;
            patch.entries.splice(index, 1);
            renderPatch();
          }) }))));
    });
  }

  // ---- Add-ons ----------------------------------------------------------
  async function loadAddonsPage() {
    const { addons } = await api("/addons");
    const target = root("addons");
    clear(target);
    const bar = actions("addons");
    clear(bar);
    bar.append(historyButton("addons-catalog", "Add-on catalog", loadAddonsPage));
    target.append(uploadPanel(addons));
    if (!addons.length) target.append(h("p", { class: "notice", text: "The catalog is empty. Upload an add-on zip above." }));
    else target.append(h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, ...["Add-on", "Version", "Category", "Size", "Status", ""].map((t) => h("th", { text: t })))),
      h("tbody", {}, addons.map((a) => h("tr", {},
        h("td", { class: "file-name" }, h("strong", { text: a.name }), h("br"), h("small", { text: `${a.id} · ${a.folders?.join(", ")}` })),
        h("td", { text: a.version }), h("td", { text: a.category }), h("td", { text: bytes(a.size) }),
        h("td", {}, a.required ? badge("required", "warn") : badge("optional"), " ", a.fileExists ? null : badge("zip missing", "bad")),
        h("td", { class: "row-actions" }, h("button", { text: "Edit", onclick: () => addonDialog(a) }),
          h("button", { text: "Remove", disabled: !can("addons.write"), onclick: action(async () => {
            if (!(await confirmAction("Remove from catalog?", `${a.name} stops being offered. Its zip stays on disk and the old catalog is in History.`))) return;
            await api(`/addons/${a.id}`, { method: "DELETE" });
            await loadAddonsPage();
          }) }))))))));
  }
  function uploadPanel() {
    const input = h("input", { type: "file", accept: ".zip", disabled: !can("addons.write") });
    const progress = h("progress", { max: 100, value: 0, hidden: true });
    const result = h("div", { class: "upload-result" });
    const send = h("button", { class: "primary", text: "Upload and check", disabled: !can("addons.write") });
    send.addEventListener("click", run(send, async () => {
      const file = input.files[0];
      if (!file) throw new Error("Choose an add-on .zip first.");
      progress.hidden = false;
      const inspection = await new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open("PUT", `/api/addons/upload?name=${encodeURIComponent(file.name)}`);
        request.setRequestHeader("Authorization", `Bearer ${state.token}`);
        request.upload.onprogress = (e) => (progress.value = e.lengthComputable ? (e.loaded / e.total) * 100 : 0);
        request.onerror = () => reject(new Error("Upload interrupted."));
        request.onload = () => {
          let data = {};
          try { data = JSON.parse(request.responseText); } catch {}
          request.status < 300 ? resolve(data) : reject(new Error(data.error || `Upload failed (HTTP ${request.status}).`));
        };
        request.send(file);
      });
      progress.hidden = true;
      publishForm(result, inspection, file.name);
    }));
    return h("section", { class: "card" }, h("h2", { text: "Add or update an add-on" }), h("p", { class: "hint", text: "The zip must contain one folder per add-on, each with its own .toc file. Uploading a zip whose folder matches an existing add-on updates it." }),
      h("div", { class: "form-row" }, input, send), progress, result);
  }
  function publishForm(target, info, fileName) {
    clear(target);
    const f = {
      id: h("input", { value: info.suggestedId, maxlength: 41 }), name: h("input", { value: info.title || info.folders[0], maxlength: 80 }),
      version: h("input", { value: info.version || "1.0.0", maxlength: 40 }), author: h("input", { value: info.author, maxlength: 80 }),
      category: h("input", { value: "Add-ons", maxlength: 40 }), description: h("textarea", { rows: 2, maxlength: 400 }),
      changelog: h("textarea", { rows: 3, maxlength: 2000 }), required: h("input", { type: "checkbox" }),
    };
    f.description.value = info.notes || "";
    const publish = h("button", { class: "primary", text: info.replaces ? "Publish update" : "Publish to catalog" });
    publish.addEventListener("click", run(publish, async () => {
      await api("/addons", { method: "POST", body: JSON.stringify({ uploadId: info.uploadId, id: f.id.value, name: f.name.value, version: f.version.value, author: f.author.value,
        category: f.category.value, description: f.description.value, changelog: f.changelog.value, required: f.required.checked }) });
      toast("Add-on published to the catalog.");
      await loadAddonsPage();
    }));
    target.append(h("div", { class: "check-result" }, badge("zip looks good", "ok"), ` ${fileName} · ${bytes(info.size)} · ${info.files} files · folders: ${info.folders.join(", ")}`, info.replaces ? badge("replaces the current version", "warn") : null),
      h("div", { class: "form-row" }, field("ID", f.id), field("Name", f.name), field("Version", f.version)),
      h("div", { class: "form-row" }, field("Author", f.author), field("Category", f.category), field("Required", h("label", { class: "checkbox" }, f.required, "Players must install it"))),
      field("Description", f.description), field("What changed", f.changelog), h("div", { class: "dialog-actions left" }, publish));
  }
  function addonDialog(addon) {
    const f = {
      name: h("input", { value: addon.name }), version: h("input", { value: addon.version }), author: h("input", { value: addon.author || "" }),
      category: h("input", { value: addon.category || "" }), homepage: h("input", { value: addon.homepage || "" }),
      description: h("textarea", { rows: 2 }), changelog: h("textarea", { rows: 3 }), required: h("input", { type: "checkbox", checked: !!addon.required }),
    };
    f.description.value = addon.description || "";
    f.changelog.value = addon.changelog || "";
    const save = h("button", { class: "primary", text: "Save", disabled: !can("addons.write") });
    const dialog = h("dialog", { class: "wide" }, h("h2", { text: `Edit ${addon.name}` }),
      h("div", { class: "form-row" }, field("Name", f.name), field("Version", f.version)), h("div", { class: "form-row" }, field("Author", f.author), field("Category", f.category)),
      field("Homepage", f.homepage), field("Description", f.description), field("What changed", f.changelog),
      field("Required", h("label", { class: "checkbox" }, f.required, "Players must install it")),
      h("div", { class: "dialog-actions" }, h("button", { text: "Close", onclick: () => dialog.close() }), save));
    save.addEventListener("click", run(save, async () => {
      await api(`/addons/${addon.id}`, { method: "PUT", body: JSON.stringify({ name: f.name.value, version: f.version.value, author: f.author.value, category: f.category.value,
        homepage: f.homepage.value, description: f.description.value, changelog: f.changelog.value, required: f.required.checked }) });
      dialog.close();
      toast("Add-on details saved.");
      await loadAddonsPage();
    }));
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  }

  // ---- Launcher releases ------------------------------------------------
  async function loadLauncherPage() {
    const { current, releases } = await api("/launcher");
    const target = root("launcher");
    clear(target);
    const bar = actions("launcher");
    clear(bar);
    bar.append(historyButton("launcher", "Launcher update manifest", loadLauncherPage));
    target.append(h("section", { class: "card" }, h("h2", { text: current ? `Live: version ${current.version}` : "No release is live" }),
      current ? h("p", { text: current.notes }) : null, current ? h("p", { class: "hint", text: `Published ${when(current.pub_date)}` }) : null));
    const installer = h("input", { type: "file", accept: ".exe", disabled: !can("launcher.publish") });
    const sig = h("input", { type: "file", accept: ".sig", disabled: !can("launcher.publish") });
    const progress = h("progress", { max: 100, value: 0, hidden: true });
    const upload = h("button", { class: "primary", text: "Upload release files", disabled: !can("launcher.publish") });
    upload.addEventListener("click", run(upload, async () => {
      const files = [installer.files[0], sig.files[0]].filter(Boolean);
      if (files.length !== 2) throw new Error("Choose the installer (.exe) and its .sig file.");
      progress.hidden = false;
      for (const file of files)
        await new Promise((resolve, reject) => {
          const request = new XMLHttpRequest();
          request.open("PUT", `/api/assets/updates?path=${encodeURIComponent(file.name)}&replace=true`);
          request.setRequestHeader("Authorization", `Bearer ${state.token}`);
          request.setRequestHeader("Content-Type", "application/octet-stream");
          request.upload.onprogress = (e) => (progress.value = e.lengthComputable ? (e.loaded / e.total) * 100 : 0);
          request.onerror = () => reject(new Error("Upload interrupted."));
          request.onload = () => {
            let data = {};
            try { data = JSON.parse(request.responseText); } catch {}
            request.status < 300 ? resolve() : reject(new Error(data.error || `Upload failed (HTTP ${request.status}).`));
          };
          request.send(file);
        });
      progress.hidden = true;
      toast("Files uploaded. Pick the release below to make it live.");
      await loadLauncherPage();
    }));
    target.append(h("section", { class: "card" }, h("h2", { text: "Upload a new release" }), h("p", { class: "hint", text: "Upload the signed NSIS installer (…_x64-setup.exe) and its .sig. Nothing reaches players until you make it live." }),
      h("div", { class: "form-row" }, field("Installer", installer), field("Signature", sig)), upload, progress));
    if (!releases.length) target.append(h("p", { class: "notice", text: "No installers found in the launcher releases folder." }));
    else {
      const rows = releases.map((r) => {
        const older = current && r.version.split(".").map(Number).join(".") < current.version.split(".").map(Number).join(".");
        const go = r.live
          ? null
          : h("button", {
              class: "primary",
              text: r.manifest && older ? "Roll back to this" : "Make live",
              disabled: !r.signed || !can("launcher.publish"),
              onclick: action(() => releaseDialog(r, current, loadLauncherPage)),
            });
        return h("tr", {},
          h("td", {}, h("strong", { text: r.version })),
          h("td", { class: "file-name", text: r.installer }),
          h("td", { text: bytes(r.size) }),
          h("td", {}, r.signed ? badge("signed", "ok") : badge("no .sig", "bad")),
          h("td", {}, r.live ? badge("live", "ok") : null),
          h("td", { class: "row-actions" }, go));
      });
      const head = h("tr", {}, ...["Version", "Installer", "Size", "Signature", "Status", ""].map((t) => h("th", { text: t })));
      target.append(h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, head), h("tbody", {}, rows))));
    }
  }
  async function releaseDialog(release, current, reload) {
    const saved = release.manifest ? await fetch(`/launcher-updates/latest-${release.version}.json`).then((r) => r.json()).catch(() => null) : null;
    const notes = h("textarea", { rows: 5, maxlength: 2000 });
    notes.value = saved?.notes || "";
    const go = h("button", { class: "primary", text: `Release ${release.version} to players` });
    const dialog = h("dialog", { class: "wide" }, h("h2", { text: `Release ${release.version}` }), h("p", { text: current ? `Players on ${current.version} will be offered this update the next time the launcher checks.` : "Players will be offered this update the next time the launcher checks." }),
      field("Release notes", notes, "Shown to players in the update prompt."), h("div", { class: "dialog-actions" }, h("button", { text: "Cancel", onclick: () => dialog.close() }), go));
    go.addEventListener("click", run(go, async () => {
      await api("/launcher/publish", { method: "POST", body: JSON.stringify({ installer: release.installer, notes: notes.value }) });
      dialog.close();
      toast(`Launcher ${release.version} is live.`);
      await reload();
    }));
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  }

  // ---- Appearance & features -------------------------------------------
  async function loadAppearancePage() {
    const { settings } = await api("/settings");
    const target = root("appearance");
    clear(target);
    const bar = actions("appearance");
    clear(bar);
    bar.append(historyButton("settings", "Settings", loadAppearancePage));
    const t = (obj, key, extra) => h("input", { value: obj[key] ?? "", ...extra });
    const b = settings.branding, a = settings.announcement, ft = settings.features, l = settings.limits;
    const f = {
      publicBaseUrl: t(settings, "publicBaseUrl", { placeholder: "http://planetkai.hopto.org:7384" }),
      productName: t(b, "productName", { maxlength: 40 }), tagline: t(b, "tagline", { maxlength: 120 }),
      accent: t(b, "accent", { type: "color" }), background: t(b, "background", { type: "color" }), panel: t(b, "panel", { type: "color" }), text: t(b, "text", { type: "color" }),
      logoUrl: t(b, "logoUrl"), wordmarkUrl: t(b, "wordmarkUrl"), websiteUrl: t(b, "websiteUrl"), discordUrl: t(b, "discordUrl"), supportUrl: t(b, "supportUrl"),
      annOn: h("input", { type: "checkbox", checked: a.enabled }), annLevel: h("select", {}, ["info", "warning", "critical"].map((v) => h("option", { value: v, text: v, selected: a.level === v }))),
      annText: h("textarea", { rows: 2, maxlength: 300 }),
      direct: h("input", { type: "checkbox", checked: ft.direct }), friends: h("input", { type: "checkbox", checked: ft.friends }), groups: h("input", { type: "checkbox", checked: ft.groups }),
      attachments: h("input", { type: "checkbox", checked: ft.attachments }), characterPresence: h("input", { type: "checkbox", checked: ft.characterPresence }),
      maxLinks: t(l, "maxLinks", { type: "number", min: 1, max: 8 }), groupMaxMembers: t(l, "groupMaxMembers", { type: "number", min: 2, max: 200 }),
      messageRetentionDays: t(l, "messageRetentionDays", { type: "number", min: 1 }), attachmentRetentionHours: t(l, "attachmentRetentionHours", { type: "number", min: 1 }),
      maxUploadMB: t(l, "maxUploadMB", { type: "number", min: 1, max: 64 }),
      communityMaxMembers: t(l, "communityMaxMembers", { type: "number", min: 2, max: 5000 }), communityMaxChannels: t(l, "communityMaxChannels", { type: "number", min: 1, max: 100 }),
      communityMaxOwned: t(l, "communityMaxOwned", { type: "number", min: 1, max: 50 }), communityMaxJoined: t(l, "communityMaxJoined", { type: "number", min: 1, max: 100 }),
    };
    f.annText.value = a.text;
    // ---- Launcher preview: the real launcher interface in a frame, fed the unsaved settings ----
    const stories = (await api("/news")).items
      .filter((i) => i.status === "published")
      .sort((x, y) => Number(!!y.pinned) - Number(!!x.pinned) || Date.parse(y.publishedAt) - Date.parse(x.publishedAt))
      .map(({ status: _s, publishAt: _p, pinned: _n, ...item }) => item);
    const previewInfo = await api("/preview-status");
    const launcherVersion = (await api("/launcher")).current?.version || "";
    const lum = (hex) => {
      const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (x, y) => {
      const [hi, lo] = [lum(x), lum(y)].sort((m, n) => n - m);
      return (hi + 0.05) / (lo + 0.05);
    };
    const checks = h("div", { class: "lp-checks" });
    const hidden = h("p", { class: "hint" });
    const frame = h("iframe", { class: "lp-frame", src: "/launcher-preview/", title: "Launcher preview" });
    const stage = h("div", { class: "lp-stage" }, frame);
    let frameReady = false;
    const fit = () => {
      const scale = Math.min(1, (stage.clientWidth || 800) / 1540);
      frame.style.transform = `scale(${scale})`;
      stage.style.height = `${Math.round(960 * scale)}px`;
    };
    new ResizeObserver(fit).observe(stage);
    const current = () => ({
      branding: { productName: f.productName.value, tagline: f.tagline.value, accent: f.accent.value, background: f.background.value, panel: f.panel.value, text: f.text.value,
        logoUrl: f.logoUrl.value, wordmarkUrl: f.wordmarkUrl.value, websiteUrl: f.websiteUrl.value, discordUrl: f.discordUrl.value, supportUrl: f.supportUrl.value },
      announcement: { enabled: f.annOn.checked, level: f.annLevel.value, text: f.annText.value },
      features: { direct: f.direct.checked, friends: f.friends.checked, groups: f.groups.checked, attachments: f.attachments.checked, characterPresence: f.characterPresence.checked },
    });
    const paint = () => {
      const c = current().branding;
      clear(checks);
      for (const [label, fg, bgc, min] of [["Text on panels", c.text, c.panel, 4.5], ["Text on background", c.text, c.background, 4.5], ["Button label on accent", c.background, c.accent, 3]]) {
        const r = ratio(fg, bgc);
        checks.append(badge(`${label}: ${r.toFixed(1)}:1${r >= min ? "" : " — hard to read"}`, r >= min ? "ok" : "bad"), " ");
      }
      const features = current().features;
      const off = Object.entries({ "Direct messages": features.direct, Friends: features.friends, "Group chats": features.groups, "Image attachments": features.attachments, "Character details": features.characterPresence })
        .filter(([, v]) => !v).map(([k]) => k);
      hidden.textContent = off.length ? `Turned off for players: ${off.join(", ")}.` : "Every social feature is on.";
      if (frameReady) frame.contentWindow.postMessage({ type: "preview", config: current(), news: stories, launcherVersion }, location.origin);
    };
    if (previewListener) window.removeEventListener("message", previewListener);
    previewListener = (event) => {
      if (event.origin === location.origin && event.source === frame.contentWindow && event.data?.type === "preview-ready") {
        frameReady = true;
        paint();
      }
    };
    window.addEventListener("message", previewListener);
    for (const input of [f.accent, f.background, f.panel, f.text, f.productName, f.tagline, f.logoUrl, f.wordmarkUrl, f.websiteUrl, f.discordUrl, f.supportUrl, f.annOn, f.annLevel, f.annText, f.direct, f.friends, f.groups, f.attachments, f.characterPresence])
      input.addEventListener("input", paint), input.addEventListener("change", paint);
    paint();
    const previewCard = h("section", { class: "card preview-card" },
      h("div", { class: "preview-head" }, h("h2", { text: "Launcher preview" }),
        h("button", { text: "Reload preview", onclick: () => { frameReady = false; frame.src = "/launcher-preview/?" + Date.now(); } })),
      h("p", { class: "hint", text: "This is the real launcher interface running with sample friends and your latest published stories. It updates as you edit; nothing is saved until you press Save settings. Chat windows, add-ons and other pages are not shown." }),
      previewInfo.available ? stage : h("p", { class: "notice", text: "The launcher interface files were not found on the CDN host. Copy the launcher's ui folder to <CDN root>/launcher-ui (or set LAUNCHER_UI_DIR) and reload." }),
      checks, hidden);
    const save = h("button", { class: "primary", text: "Save settings", disabled: !can("settings.write") });
    save.addEventListener("click", run(save, async () => {
      const num = (i) => Number(i.value);
      await api("/settings", { method: "PUT", body: JSON.stringify({ settings: {
        publicBaseUrl: f.publicBaseUrl.value,
        branding: { productName: f.productName.value, tagline: f.tagline.value, accent: f.accent.value, background: f.background.value, panel: f.panel.value, text: f.text.value,
          logoUrl: f.logoUrl.value, websiteUrl: f.websiteUrl.value, discordUrl: f.discordUrl.value, supportUrl: f.supportUrl.value },
        announcement: { enabled: f.annOn.checked, level: f.annLevel.value, text: f.annText.value },
        features: { direct: f.direct.checked, friends: f.friends.checked, groups: f.groups.checked, attachments: f.attachments.checked, characterPresence: f.characterPresence.checked },
        limits: { maxLinks: num(f.maxLinks), groupMaxMembers: num(f.groupMaxMembers), messageRetentionDays: num(f.messageRetentionDays), attachmentRetentionHours: num(f.attachmentRetentionHours), maxUploadMB: num(f.maxUploadMB),
          communityMaxMembers: num(f.communityMaxMembers), communityMaxChannels: num(f.communityMaxChannels), communityMaxOwned: num(f.communityMaxOwned), communityMaxJoined: num(f.communityMaxJoined) },
      } }) });
      toast("Settings saved and applied.");
      await loadAppearancePage();
    }));
    const toggle = (input, text) => h("label", { class: "checkbox" }, input, text);
    target.append(
      previewCard,
      h("section", { class: "card" }, h("h2", { text: "Branding" }), h("div", { class: "form-row" }, field("Product name", f.productName), field("Tagline", f.tagline)),
        h("div", { class: "form-row" }, field("Accent", f.accent), field("Background", f.background), field("Panel", f.panel), field("Text", f.text)),
        h("div", { class: "form-row" }, field("Logo (title bar)", f.logoUrl, "Small square mark. Upload artwork in the Asset library (Launcher artwork) and paste its /media/ address."), field("Wordmark (sidebar)", f.wordmarkUrl, "The large game logo above the realm status.")),
        h("div", { class: "form-row" }, field("Website", f.websiteUrl), field("Discord", f.discordUrl), field("Support", f.supportUrl))),
      h("section", { class: "card" }, h("h2", { text: "Announcement banner" }), toggle(f.annOn, "Show a banner in the launcher"), h("div", { class: "form-row" }, field("Level", f.annLevel)), field("Message", f.annText)),
      h("section", { class: "card" }, h("h2", { text: "Social features" }), h("div", { class: "toggles" }, toggle(f.direct, "Direct messages"), toggle(f.friends, "Friends"), toggle(f.groups, "Group chats"), toggle(f.attachments, "Image attachments"), toggle(f.characterPresence, "Character details for friends")),
        h("p", { class: "hint", text: "Turning a feature off takes effect immediately for the launcher and in-game chat." })),
      h("section", { class: "card" }, h("h2", { text: "Limits" }), h("div", { class: "form-row" }, field("Game accounts per profile", f.maxLinks), field("Members per group", f.groupMaxMembers), field("Upload size (MB)", f.maxUploadMB)),
        h("div", { class: "form-row" }, field("Attachment retention (hours)", f.attachmentRetentionHours), field("Message retention (days)", f.messageRetentionDays, "Community messages older than this are removed automatically."))),
      h("section", { class: "card" }, h("h2", { text: "Communities" }), h("div", { class: "form-row" }, field("Members per community", f.communityMaxMembers), field("Channels per community", f.communityMaxChannels)),
        h("div", { class: "form-row" }, field("Communities one player can own", f.communityMaxOwned), field("Communities one player can join", f.communityMaxJoined))),
      h("section", { class: "card" }, h("h2", { text: "Public address" }), field("Address used in published links", f.publicBaseUrl, "Add-on and launcher update links are built from this. Leave blank to reuse the current one.")),
      h("div", { class: "dialog-actions left" }, save));
  }

  // ---- Admins & account -------------------------------------------------
  async function loadUsersPage() {
    const target = root("users");
    clear(target);
    clear(actions("users"));
    const current = h("input", { type: "password", autocomplete: "current-password" });
    const next = h("input", { type: "password", autocomplete: "new-password", minlength: 10 });
    const change = h("button", { text: "Change password" });
    change.addEventListener("click", run(change, async () => {
      await api("/auth/password", { method: "POST", body: JSON.stringify({ current: current.value, next: next.value }) });
      toast("Password changed. Sign in again.");
      $("#signOut").click();
    }));
    target.append(h("section", { class: "card" }, h("h2", { text: `Your account: ${state.user.name}` }), h("p", { text: `Role: ${state.user.role}. ${state.user.capabilities.length ? "You can: " + state.user.capabilities.join(", ") : "Read-only access."}` }),
      h("div", { class: "form-row" }, field("Current password", current), field("New password (10+ characters)", next)), change));
    if (!can("users.manage")) return;
    const { users, roles } = await api("/users");
    const name = h("input", { maxlength: 32, autocomplete: "off" });
    const password = h("input", { type: "password", minlength: 10, autocomplete: "new-password" });
    const role = h("select", {}, roles.map((r) => h("option", { value: r, text: r, selected: r === "editor" })));
    const create = h("button", { class: "primary", text: "Add admin" });
    create.addEventListener("click", run(create, async () => {
      await api("/users", { method: "POST", body: JSON.stringify({ name: name.value, password: password.value, role: role.value }) });
      toast("Admin added.");
      await loadUsersPage();
    }));
    target.append(h("section", { class: "card" }, h("h2", { text: "Add an admin" }), h("div", { class: "form-row" }, field("User name", name), field("Password", password), field("Role", role)), create,
      h("p", { class: "hint", text: "Owner: everything including admins. Admin: everything else. Editor: news, patch notes and add-ons. Viewer: read-only." })));
    target.append(h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, ...["User", "Role", "Last sign-in", "Status", ""].map((t) => h("th", { text: t })))),
      h("tbody", {}, users.map((u) => {
        const select = h("select", {}, roles.map((r) => h("option", { value: r, text: r, selected: r === u.role })));
        select.addEventListener("change", action(async () => {
          await api(`/users/${u.id}`, { method: "PUT", body: JSON.stringify({ role: select.value }) });
          toast(`${u.name} is now ${select.value}.`);
          await loadUsersPage();
        }));
        return h("tr", {}, h("td", { class: "file-name", text: u.name }), h("td", {}, select), h("td", { text: when(u.lastLogin) }), h("td", {}, u.disabled ? badge("disabled", "bad") : badge("active", "ok")),
          h("td", { class: "row-actions" },
            h("button", { text: u.disabled ? "Enable" : "Disable", onclick: action(async () => {
              await api(`/users/${u.id}`, { method: "PUT", body: JSON.stringify({ disabled: !u.disabled }) });
              await loadUsersPage();
            }) }),
            h("button", { text: "Reset password", onclick: action(async () => {
              const value = prompt(`New password for ${u.name} (10+ characters):`);
              if (!value) return;
              await api(`/users/${u.id}/password`, { method: "POST", body: JSON.stringify({ password: value }) });
              toast("Password reset. Their sessions were signed out.");
            }) }),
            h("button", { text: "Delete", disabled: u.id === state.user.id, onclick: action(async () => {
              if (!(await confirmAction("Delete this admin?", `${u.name} can no longer sign in. Their past actions stay in the audit log.`))) return;
              await api(`/users/${u.id}`, { method: "DELETE" });
              await loadUsersPage();
            }) })));
      })))));
  }

  // ---- Audit log --------------------------------------------------------
  async function loadAuditPage() {
    const target = root("audit");
    clear(target);
    clear(actions("audit"));
    const q = h("input", { type: "search", placeholder: "Search actions…" });
    const user = h("input", { type: "search", placeholder: "Filter by user" });
    const body = h("tbody");
    const load = action(async () => {
      const { entries } = await api(`/audit?limit=300&q=${encodeURIComponent(q.value)}&user=${encodeURIComponent(user.value)}`);
      clear(body);
      if (!entries.length) body.append(h("tr", {}, h("td", { class: "empty", colspan: 6, text: "Nothing matches." })));
      for (const e of entries)
        body.append(h("tr", {}, h("td", { text: when(e.at) }), h("td", { text: e.user }), h("td", { text: e.role }), h("td", { class: "file-name", text: e.detail || e.action }),
          h("td", {}, badge(String(e.status), e.status < 300 ? "ok" : "bad")), h("td", { text: e.ip })));
    });
    q.addEventListener("input", () => { clearTimeout(q.timer); q.timer = setTimeout(load, 250); });
    user.addEventListener("input", () => { clearTimeout(user.timer); user.timer = setTimeout(load, 250); });
    target.append(h("div", { class: "table-tools" }, q, user, h("button", { text: "Refresh", onclick: load })),
      h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, ...["When", "User", "Role", "What", "Result", "From"].map((t) => h("th", { text: t })))), body)));
    await load();
  }

  document.body.append(h("dialog", { id: "historyDialog", class: "wide" }, h("h2", { id: "historyTitle" }), h("div", { id: "historyBody" }),
    h("div", { class: "dialog-actions" }, h("button", { text: "Close", onclick: () => $("#historyDialog").close() }))));

  window.managerPages = { news: loadNewsPage, patchnotes: loadPatchPage, addons: loadAddonsPage, launcher: loadLauncherPage, appearance: loadAppearancePage, users: loadUsersPage, audit: loadAuditPage };
})();
