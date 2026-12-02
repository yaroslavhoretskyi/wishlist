import { cleanText, defaultTitle, isAttachedPhoto, maxPhotoLength, normalizeList, validLink } from "./wishlist-data.js?v=5";
import { connectCloud, createReservations } from "./cloud-client.js";

const byId = (id) => document.getElementById(id);
const emptyList = { title: defaultTitle, description: "", items: [] };
const publicUrl = new URL("./", window.location.href);
const dataUrl = new URL("wishlist.json", publicUrl);
const draftKey = `wishbook:draft:${dataUrl.pathname}`;
const editing = new URLSearchParams(window.location.search).get("edit") === "1";
const localPreview = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);

const wishDialog = byId("wish-dialog");
const wishForm = byId("wish-form");
const productLink = wishForm.elements.namedItem("url");
const fillProduct = byId("fill-product");
const profileDialog = byId("profile-dialog");
const profileForm = byId("profile-form");
const shareDialog = byId("share-dialog");
const shareUrl = byId("share-url");
const filters = byId("filters");
const wishGrid = byId("wish-grid");
const cloudDialog = byId("cloud-dialog");
const cloudForm = byId("cloud-form");
const cloudValue = document.querySelector('meta[name="wishbook-api"]').content.trim();
const ownerForm = byId("owner-form");
const ownerField = ownerForm.elements.namedItem("key");
const ownerSubmit = byId("owner-submit");
const authenticatorForm = byId("authenticator-form");
const authenticatorCode = authenticatorForm.elements.namedItem("code");
const authenticatorSubmit = byId("authenticator-submit");
const authenticatorBack = byId("authenticator-back");

let publishedList;
let publishedRevision = null;
let draftRevision = null;
let cloud;
let cloudReady = false;
let cloudPublishing = false;
let ownerChallenge = "";
let ownerSession = "";
let reservations;
let list = emptyList;
let selectedCategory = null;
let editedWishId = null;
let attachedPhoto = "";
let wishFormSession = 0;
let importedFields = {};
let storageAvailable = true;

function photoJpeg(image, maxDimension, quality) {
  const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  context.fillStyle = "#fcf9f5";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

async function preparePhoto(file) {
  if (file.size > 20 * 1024 * 1024) throw new Error("Choose a photo under 20 MB.");
  if (!["image/jpeg", "image/png", "image/webp", "image/avif"].includes(file.type)) {
    throw new Error("Choose a JPEG, PNG, WebP, or AVIF photo.");
  }

  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const full = photoJpeg(image, 850, 0.8);
    const result = full.length <= maxPhotoLength ? full : photoJpeg(image, 500, 0.68);
    if (isAttachedPhoto(result)) return result;
  } catch {
    throw new Error("This photo could not be loaded. Try a different photo.");
  } finally {
    URL.revokeObjectURL(url);
  }
  throw new Error("This photo could not be resized. Try a smaller photo.");
}

function readDraft() {
  let saved;
  try {
    saved = localStorage.getItem(draftKey);
  } catch {
    storageAvailable = false;
    return null;
  }
  try {
    if (!saved) return null;
    const data = JSON.parse(saved);
    return { list: normalizeList(data.list ?? data), revision: data.revision ?? null };
  } catch {
    return null;
  }
}

function matchesPublished(candidate) {
  return Boolean(publishedList) && JSON.stringify(candidate) === JSON.stringify(publishedList);
}

function saveDraft(update, rebase = false) {
  const saved = storageAvailable ? readDraft() : null;
  const current = saved?.list ?? list;
  if (rebase || matchesPublished(current)) draftRevision = publishedRevision;
  else if (saved) draftRevision = saved.revision;
  list = update(current);
  try {
    localStorage.setItem(draftKey, JSON.stringify({ list, revision: draftRevision }));
    storageAvailable = true;
  } catch {
    storageAvailable = false;
  }
  render();
}

function categoryKey(category) {
  return category.toLowerCase();
}

function getCategories() {
  const categories = new Map();
  for (const { category } of list.items) {
    if (category && !categories.has(categoryKey(category))) {
      categories.set(categoryKey(category), category);
    }
  }
  return categories;
}

function renderFilters(categories) {
  filters.replaceChildren();
  filters.hidden = categories.size === 0;
  if (!categories.has(selectedCategory)) selectedCategory = null;

  for (const [key, label] of [[null, "All wishes"], ...categories]) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button filter";
    button.textContent = label;
    button.setAttribute("aria-pressed", String(selectedCategory === key));
    button.addEventListener("click", () => {
      selectedCategory = key;
      filters.querySelector("[aria-pressed='true']")?.setAttribute("aria-pressed", "false");
      button.setAttribute("aria-pressed", "true");
      renderWishes();
    });
    filters.append(button);
  }
}

function setText(element, text) {
  element.textContent = text;
  element.hidden = !text;
}

function renderWish(wish) {
  const card = byId("wish-template").content.firstElementChild.cloneNode(true);
  const reservable = Boolean(reservations) && !wish.example;
  card.dataset.tone = categoryKey(wish.category);
  if (wish.image) {
    const photo = card.querySelector(".wish-photo");
    const image = document.createElement("img");
    image.alt = "";
    image.loading = "lazy";
    image.decoding = "async";
    image.addEventListener("error", () => image.remove(), { once: true });
    image.src = wish.image;
    photo.append(image);
  }
  setText(card.querySelector(".wish-category"), wish.category);
  setText(card.querySelector(".wish-price"), wish.price);
  setText(card.querySelector(".wish-title"), wish.title);
  setText(card.querySelector(".wish-note"), wish.note);
  card.querySelector(".wish-meta").hidden = !wish.category && !wish.price;
  card.querySelector(".wish-actions").hidden = !wish.url && !editing && !reservable;

  if (wish.url) {
    const link = card.querySelector(".wish-link");
    link.href = wish.url;
    link.hidden = false;
    link.setAttribute("aria-label", `View item: ${wish.title}`);
  }
  if (editing) {
    card.dataset.wishId = wish.id;
    const button = card.querySelector(".wish-edit");
    button.hidden = false;
    button.setAttribute("aria-label", `Edit ${wish.title}`);
    button.addEventListener("click", () => openWish(wish));

    const receivedButton = card.querySelector(".wish-received");
    const action = wish.received ? "Move back to wishlist" : "Mark received";
    card.querySelector(".wish-received-badge").hidden = !wish.received;
    receivedButton.hidden = false;
    receivedButton.textContent = action;
    receivedButton.setAttribute("aria-label", `${action}: ${wish.title}`);
    receivedButton.addEventListener("click", () => {
      saveDraft((current) => ({
        ...current,
        items: current.items.map((item) => item.id === wish.id ? { ...item, received: !wish.received } : item),
      }));
      focusWish(wish.id, ".wish-received");
    });
  }
  if (reservable) {
    card.dataset.reservationId = wish.id;
    card.querySelector(".wish-reserve").addEventListener("click", () => reservations.toggle(wish.id, wish.title));
  }
  return card;
}

function syncReservations() {
  if (!reservations) return;
  byId("reservation-message").textContent = reservations.message();
  for (const card of wishGrid.querySelectorAll("[data-reservation-id]")) {
    const state = reservations.status(card.dataset.reservationId);
    const title = card.querySelector(".wish-title").textContent;
    const button = card.querySelector(".wish-reserve");
    const badge = card.querySelector(".reservation-badge");
    setText(badge, state.owned ? "Reserved by you" : state.reserved ? "Reserved" : "");
    button.hidden = state.reserved && !state.owned;
    const action = state.owned ? "Release reservation" : "Reserve";
    button.textContent = state.busy ? "Saving…" : action;
    button.setAttribute("aria-label", `${action}: ${title}`);
    button.disabled = state.busy || !state.ready;
  }
}

function renderWishes() {
  const wishes = list.items.filter((wish) =>
    selectedCategory === null || categoryKey(wish.category) === selectedCategory
  );
  const count = wishes.length;
  const examples = wishes.filter((wish) => wish.example).length;
  let summary = `${count} ${count === 1 ? "wish" : "wishes"}`;
  if (examples === count && examples) summary += " · Sample list";
  else if (examples) summary += ` · ${examples} ${examples === 1 ? "sample" : "samples"}`;
  const received = wishes.filter((wish) => wish.received).length;
  if (received) summary += ` · ${received} received`;
  byId("wish-count").textContent = summary;

  wishGrid.replaceChildren(...wishes.map(renderWish));
  const message = count ? "" : editing ? "Add a wish to start your list." : "There are no wishes on this list yet.";
  setText(byId("empty-state"), message);
  syncReservations();
}

function render() {
  const title = byId("list-title");
  title.textContent = list.title;
  if (list.title === defaultTitle) {
    const accent = document.createElement("em");
    accent.textContent = "wish list.";
    title.replaceChildren("My ", accent);
  }
  document.title = `${list.title} · Wishbook`;
  setText(byId("list-description"), list.description);

  const categories = getCategories();
  renderFilters(categories);
  renderWishes();

  if (editing) {
    byId("remove-samples").hidden = !list.items.some((wish) => wish.example);
    const different = Boolean(publishedList) && !matchesPublished(list);
    const stale = cloudReady && different && draftRevision !== publishedRevision;
    byId("reset-draft").hidden = !different;
    byId("lock-editor").hidden = !ownerSession;
    const publishButton = byId("publish-cloud");
    publishButton.hidden = !cloudReady;
    publishButton.disabled = stale || (Boolean(publishedRevision) && !different);
    byId("export-draft").textContent = cloud ? "Export JSON" : "Export for GitHub";
    const messages = [];
    if (!publishedList) messages.push("The published list could not be loaded.");
    if (stale) messages.push("The live list has changed. Export a copy of this draft or reset it to the published list.");
    else if (!storageAvailable) messages.push("Browser storage is unavailable. Publish or export before closing this page.");
    else if (cloudReady && !publishedRevision) messages.push("Ready for the first Cloudflare publish. Changes save in this browser until you publish.");
    else if (different) messages.push(cloudReady
      ? "Saved in this browser. Publish to update your shared link."
      : "Saved in this browser. Export to publish your changes.");
    else messages.push(publishedList ? "Your draft matches the published list." : "Changes are saved in this browser.");
    byId("draft-state").textContent = messages.join(" ");

    byId("categories").replaceChildren(...Array.from(categories.values(), (category) => {
      const option = document.createElement("option");
      option.value = category;
      return option;
    }));
  }
}

function openWish(wish) {
  editedWishId = wish?.id ?? null;
  wishFormSession += 1;
  importedFields = {};
  wishForm.reset();
  for (const name of ["title", "category", "price", "note", "url"]) {
    wishForm.elements.namedItem(name).value = wish?.[name] ?? "";
  }
  const image = wish?.image ?? "";
  showAttachedPhoto(isAttachedPhoto(image) ? image : "");
  wishForm.elements.namedItem("image").value = attachedPhoto ? "" : image;
  setText(byId("wish-error"), "");
  setText(byId("product-import-status"), "");
  fillProduct.hidden = !cloud || !ownerSession;
  fillProduct.disabled = false;
  byId("wish-dialog-title").textContent = wish ? "Edit wish" : "Add a wish";
  byId("remove-wish").hidden = !wish;
  wishDialog.showModal();
  if (!wish && !fillProduct.hidden) productLink.focus();
}

fillProduct.addEventListener("click", async () => {
  if (!cloud || !ownerSession || !wishDialog.open || fillProduct.disabled) return;
  const url = validLink(productLink.value.trim());
  const status = byId("product-import-status");
  if (!url.startsWith("https://")) {
    setText(status, "Enter an HTTPS product link.");
    productLink.focus();
    return;
  }

  const session = wishFormSession;
  const isCurrent = () => wishDialog.open && wishFormSession === session;
  fillProduct.disabled = true;
  setText(status, "Reading product details…");
  try {
    const result = await cloud("/products/preview", {
      method: "POST",
      headers: { "Authorization": `Bearer ${ownerSession}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (!isCurrent()) return;
    if (validLink(productLink.value.trim()) !== url) {
      setText(status, "The link changed. Select Fill from link again.");
      return;
    }

    let applied = 0;
    for (const name of ["title", "price", "category", "image", "note"]) {
      if (name === "image" && (attachedPhoto || wishForm.elements.namedItem("photo").files.length)) continue;
      const field = wishForm.elements.namedItem(name);
      if (field.value.trim() && field.value !== importedFields[name]) continue;
      const value = cleanText(result?.[name], field.maxLength);
      field.value = value;
      importedFields[name] = value;
      if (value) applied += 1;
    }

    const message = applied ? "Details filled. Review them before saving." : "Details found. Your entries were kept.";
    setText(status, [message, cleanText(result?.notice, 150)].filter(Boolean).join(" "));
  } catch (error) {
    if (!isCurrent()) return;
    const message = error.status === 401
      ? "Lock and unlock the editor to import again. You can save this wish as a draft first."
      : error.status ? error.message : "Product details could not be read. You can still enter them by hand.";
    setText(status, message);
  } finally {
    if (isCurrent()) fillProduct.disabled = false;
  }
});

function showAttachedPhoto(photo) {
  attachedPhoto = photo;
  const preview = byId("photo-preview");
  if (photo) preview.src = photo;
  else preview.removeAttribute("src");
  byId("saved-photo").hidden = !photo;
}

byId("remove-photo").addEventListener("click", () => {
  showAttachedPhoto("");
  wishForm.elements.namedItem("photo").focus();
});

function focusWish(id, action = ".wish-edit") {
  const card = Array.from(wishGrid.children).find((wish) => wish.dataset.wishId === id);
  (card?.querySelector(action) ?? byId("add-wish")).focus();
}

wishForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const { photo, ...fields } = Object.fromEntries(new FormData(wishForm));
  for (const key of Object.keys(fields)) fields[key] = fields[key].trim();

  let error = "";
  if (!fields.title) error = "Enter an item name.";
  else if (fields.url && !validLink(fields.url)) error = "Enter a product link that starts with https:// or http://.";
  else if (!photo.size && fields.image && !validLink(fields.image, true)) {
    error = "Enter an HTTPS image URL or an image path under assets/.";
  }
  setText(byId("wish-error"), error);
  if (error) return;

  if (photo.size) {
    const session = wishFormSession;
    const submit = wishForm.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
      fields.image = await preparePhoto(photo);
    } catch (photoError) {
      if (wishDialog.open && session === wishFormSession) setText(byId("wish-error"), photoError.message);
      return;
    } finally {
      submit.disabled = false;
    }
    if (!wishDialog.open || session !== wishFormSession) return;
  } else {
    fields.image ||= attachedPhoto;
  }

  const id = editedWishId ?? (crypto.randomUUID?.() ?? `wish-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const wish = normalizeList({ items: [{ id, ...fields }] }).items[0];
  if (selectedCategory !== categoryKey(wish.category)) selectedCategory = null;

  wishDialog.close();
  saveDraft((current) => ({
    ...current,
    items: current.items.some((item) => item.id === id)
      ? current.items.map((item) => item.id === id ? { ...wish, received: item.received } : item)
      : [...current.items, wish],
  }));
  focusWish(id);
});

byId("remove-wish").addEventListener("click", () => {
  if (!window.confirm("Remove this wish from your draft?")) return;
  wishDialog.close();
  saveDraft((current) => ({ ...current, items: current.items.filter((wish) => wish.id !== editedWishId) }));
  byId("add-wish").focus();
});

byId("add-wish").addEventListener("click", () => openWish());
byId("remove-samples").addEventListener("click", () => {
  saveDraft((current) => ({ ...current, items: current.items.filter((wish) => !wish.example) }));
  byId("add-wish").focus();
});

byId("reset-draft").addEventListener("click", () => {
  if (!publishedList || !window.confirm("Replace your draft with the published wish list?")) return;
  selectedCategory = null;
  saveDraft(() => publishedList, true);
  byId("export-draft").focus();
});

function openProfile() {
  profileForm.elements.namedItem("title").value = list.title;
  profileForm.elements.namedItem("description").value = list.description;
  profileDialog.showModal();
}

profileForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const values = new FormData(profileForm);
  const title = cleanText(values.get("title"), 70);
  if (!title) {
    const input = profileForm.elements.namedItem("title");
    input.setCustomValidity("Enter a list title.");
    input.reportValidity();
    return;
  }
  profileDialog.close();
  saveDraft((current) => ({ ...current, title, description: cleanText(values.get("description"), 240) }));
});
profileForm.elements.namedItem("title").addEventListener("input", (event) => event.target.setCustomValidity(""));

const publishDialog = byId("publish-dialog");
byId("export-draft").addEventListener("click", () => {
  if (cloud) downloadDraft();
  else publishDialog.showModal();
});
byId("download-draft").addEventListener("click", downloadDraft);

function downloadDraft() {
  const blob = new Blob([`${JSON.stringify(list, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "wishlist.json";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

byId("publish-cloud").addEventListener("click", () => {
  cloudForm.reset();
  setText(byId("cloud-error"), "");
  cloudDialog.showModal();
});

cloudDialog.addEventListener("close", () => cloudForm.reset());
cloudDialog.addEventListener("cancel", (event) => {
  if (cloudPublishing) event.preventDefault();
});

cloudForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (cloudPublishing || !cloudReady || !ownerSession) return;
  const snapshot = list;
  const controls = cloudDialog.querySelectorAll("button");
  cloudPublishing = true;
  for (const button of controls) button.disabled = true;
  setText(byId("cloud-error"), "");
  try {
    const result = await cloud("/wishlist", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${ownerSession}` },
      body: JSON.stringify({ list: snapshot, baseRevision: draftRevision }),
    });
    if (!result?.revision) throw new Error("The publish could not be confirmed. Reload to check the live list.");
    publishedList = snapshot;
    publishedRevision = result.revision;
    saveDraft((current) => current, true);
    cloudDialog.close();
    byId("draft-state").textContent = "Published. The shared link now shows your wishlist.";
    nav.focus();
  } catch (error) {
    if (error.status === 401) {
      cloudDialog.close();
      showOwnerSignIn("Your session expired. Sign in again to publish your saved draft.");
    } else {
      setText(byId("cloud-error"), error.message || "The wishlist could not be published.");
    }
  } finally {
    cloudPublishing = false;
    for (const button of controls) button.disabled = false;
  }
});

function openShare() {
  shareUrl.value = publicUrl.href;
  byId("share-message").textContent = "";
  byId("share-hint").hidden = !localPreview;
  shareDialog.showModal();
  shareUrl.select();
}

byId("share-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await navigator.clipboard.writeText(publicUrl.href);
    byId("share-message").textContent = "Link copied.";
  } catch {
    shareUrl.focus();
    shareUrl.select();
    byId("share-message").textContent = "The link is selected. Copy it to share.";
  }
});

for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => button.closest("dialog").close());
}

const nav = byId("nav-action");
const heroAction = byId("hero-action");
byId("home-link").href = publicUrl.href;

if (editing) {
  document.body.dataset.editing = "";
  nav.href = publicUrl.href;
  nav.textContent = "View public list";
  heroAction.querySelector("use").setAttribute("href", "#icon-pen");
  heroAction.querySelector("span").textContent = "Edit title and intro";
  heroAction.classList.replace("button-primary", "button-outline");
  heroAction.addEventListener("click", openProfile);
  byId("lock-editor").addEventListener("click", () => window.location.reload());
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && ownerSession) window.location.reload();
  });
  window.addEventListener("storage", (event) => {
    if ((event.key !== draftKey && event.key !== null) || !storageAvailable || (protectedEditor && !ownerSession)) return;
    restoreDraft();
    render();
  });
} else {
  if (localPreview) {
    nav.href = new URL("?edit=1", publicUrl).href;
    nav.textContent = "Edit list";
  }
  heroAction.addEventListener("click", openShare);
}

try {
  cloud = connectCloud(cloudValue, localPreview);
} catch (error) {
  console.error("Could not connect to the wishlist service", error);
}
const protectedEditor = editing && (localPreview ? Boolean(cloud) : Boolean(cloudValue));

function clearAuthenticatorSetup() {
  const canvas = byId("authenticator-qr");
  canvas.hidden = true;
  canvas.width = 0;
  canvas.height = 0;
  byId("authenticator-scan").hidden = true;
  byId("authenticator-manual").open = false;
  byId("authenticator-key").textContent = "";
  byId("authenticator-setup").hidden = true;
}

function showOwnerSignIn(message = "") {
  ownerChallenge = "";
  ownerSession = "";
  clearAuthenticatorSetup();
  byId("authenticator-step").hidden = true;
  ownerForm.hidden = false;
  byId("owner-title").textContent = "Owner sign-in";
  document.title = "Owner sign-in · Wishbook";
  byId("wishlist-content").hidden = true;
  byId("owner-panel").hidden = false;
  byId("skip-link").textContent = "Skip to sign-in";
  byId("skip-link").href = "#owner-title";
  setText(byId("owner-error"), message || (cloud ? "" : "Owner sign-in is unavailable."));
  ownerField.value = "";
  ownerField.disabled = !cloud;
  ownerSubmit.disabled = !cloud;
  (cloud ? ownerField : byId("owner-title")).focus();
}

async function drawAuthenticatorQr(key, challenge) {
  try {
    const { encode } = await import("./vendor/uqr.js");
    if (ownerChallenge !== challenge) return;
    const uri = `otpauth://totp/Wishbook:Owner?secret=${encodeURIComponent(key)}&issuer=Wishbook`;
    const { data, size } = encode(uri, { ecc: "M", border: 4 });
    const canvas = byId("authenticator-qr");
    const pixelSize = 6;
    canvas.width = size * pixelSize;
    canvas.height = canvas.width;
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#000";
    for (const [row, cells] of data.entries()) {
      for (const [column, dark] of cells.entries()) {
        if (dark) context.fillRect(column * pixelSize, row * pixelSize, pixelSize, pixelSize);
      }
    }
    canvas.hidden = false;
    byId("authenticator-scan").hidden = false;
  } catch {
    if (ownerChallenge === challenge) byId("authenticator-manual").open = true;
  }
}

function showAuthenticatorStep(challenge, setupKey) {
  ownerChallenge = challenge;
  ownerForm.hidden = true;
  byId("owner-title").textContent = setupKey ? "Set up Google Authenticator" : "Enter authenticator code";
  byId("authenticator-step").hidden = false;
  authenticatorForm.reset();
  setText(byId("authenticator-error"), "");
  authenticatorSubmit.textContent = setupKey ? "Connect authenticator" : "Unlock editor";
  if (setupKey) {
    byId("authenticator-key").textContent = setupKey;
    byId("authenticator-setup").hidden = false;
    drawAuthenticatorQr(setupKey, challenge);
  }
  authenticatorCode.focus();
}

ownerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!protectedEditor || !cloud || ownerSubmit.disabled) return;
  const key = ownerField.value.trim();
  ownerField.value = "";
  if (!key) {
    setText(byId("owner-error"), "Enter your owner key.");
    ownerField.focus();
    return;
  }
  ownerField.disabled = true;
  ownerSubmit.disabled = true;
  ownerSubmit.textContent = "Checking key…";
  setText(byId("owner-error"), "");
  try {
    const result = await cloud("/owner/session", {
      method: "POST",
      headers: { "Authorization": `Bearer ${key}` },
    });
    if (!result?.challenge) throw new Error("Could not start sign-in. Try again.");
    showAuthenticatorStep(result.challenge, result.setupKey);
  } catch (error) {
    setText(byId("owner-error"), error.status === 401 ? error.message : "Could not start sign-in. Try again.");
  } finally {
    ownerField.disabled = false;
    ownerSubmit.disabled = false;
    ownerSubmit.textContent = "Continue";
    if (!ownerChallenge) ownerField.focus();
  }
});

authenticatorBack.addEventListener("click", () => showOwnerSignIn());
authenticatorForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!ownerChallenge || authenticatorSubmit.disabled) return;
  const code = authenticatorCode.value.trim();
  const label = authenticatorSubmit.textContent;
  authenticatorCode.disabled = true;
  authenticatorSubmit.disabled = true;
  authenticatorBack.disabled = true;
  authenticatorSubmit.textContent = "Checking code…";
  setText(byId("authenticator-error"), "");
  try {
    const result = await cloud("/owner/authenticator", {
      method: "POST",
      headers: { "Authorization": `Bearer ${ownerChallenge}`, "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    if (!result?.session) throw new Error("Could not open the editor. Try again.");
    ownerSession = result.session;
    ownerChallenge = "";
    clearAuthenticatorSetup();
    await loadWishlist();
    byId("owner-panel").hidden = true;
    byId("wishlist-content").hidden = false;
    byId("skip-link").textContent = "Skip to wishes";
    byId("skip-link").href = "#wishes";
    heroAction.focus();
  } catch (error) {
    if (error.status === 401) showOwnerSignIn(error.message);
    else setText(byId("authenticator-error"), error.status ? error.message : "Could not check the code. Try again.");
  } finally {
    authenticatorCode.disabled = false;
    authenticatorSubmit.disabled = false;
    authenticatorBack.disabled = false;
    authenticatorSubmit.textContent = label;
    authenticatorCode.value = "";
    if (ownerChallenge && !ownerSession) authenticatorCode.focus();
  }
});

function restoreDraft() {
  const draft = readDraft();
  list = draft?.list ?? publishedList ?? emptyList;
  draftRevision = !draft || matchesPublished(list) ? publishedRevision : draft.revision;
}

async function loadWishlist() {
  publishedList = undefined;
  publishedRevision = null;
  cloudReady = false;
  try {
    if (cloud) {
      const live = await cloud("/wishlist", ownerSession ? { headers: { "Authorization": `Bearer ${ownerSession}` } } : undefined);
      if (live.list) {
        publishedList = normalizeList(live.list);
        publishedRevision = live.revision;
      }
      cloudReady = true;
    }
    if (!publishedList) {
      const response = await fetch(dataUrl, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      publishedList = normalizeList(await response.json());
    }
  } catch (error) {
    console.error("Could not load the published wishlist", error);
  }

  if (editing || publishedList) {
    if (editing) restoreDraft();
    else list = { ...publishedList, items: publishedList.items.filter((wish) => !wish.received) };
    if (!editing && cloudReady && publishedRevision && list.items.some((wish) => !wish.example)) {
      reservations = createReservations(cloud, draftKey, syncReservations);
      const refreshReservations = () => {
        if (document.visibilityState === "visible") reservations.refresh();
      };
      document.addEventListener("visibilitychange", refreshReservations);
      window.addEventListener("focus", refreshReservations);
      window.addEventListener("storage", (event) => {
        if (event.key === null || event.key.startsWith(`${draftKey}:reservation:`)) refreshReservations();
      });
      window.setInterval(refreshReservations, 30_000);
      reservations.refresh();
    }
    render();
    heroAction.hidden = false;
    byId("draft-bar").hidden = !editing;
    byId("collection-actions").hidden = !editing;
  } else {
    byId("wish-count").textContent = "";
    const message = window.location.protocol === "file:"
      ? "Open the app through a local web server to load the wishlist. See the README for the command."
      : "The wishlist could not be loaded. Try refreshing the page.";
    setText(byId("empty-state"), message);
  }
  byId("wishes").setAttribute("aria-busy", "false");
}

if (protectedEditor) showOwnerSignIn();
else await loadWishlist();
