export const defaultTitle = "My wish list";
export const maxPhotoLength = 160_000;

export function cleanText(value, limit) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

export function validLink(value, image = false) {
  if (!value) return "";
  if (image && /^assets\/[\w.-]+\.(?:avif|gif|jpe?g|png|webp)$/i.test(value)) return value;

  try {
    const url = new URL(value);
    if (url.username || url.password) return "";
    if (url.protocol === "https:" || (!image && url.protocol === "http:")) return url.href;
  } catch {
    return "";
  }
  return "";
}

export function isAttachedPhoto(value) {
  return typeof value === "string" && value.length <= maxPhotoLength &&
    /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

export function normalizeList(data) {
  if (!Array.isArray(data?.items)) throw new Error("Expected a list of wishes");

  const ids = new Set();
  const items = data.items.map((item, index) => {
    const title = cleanText(item?.title, 100);
    if (!title) throw new Error(`Wish ${index + 1} needs a title`);

    const baseId = cleanText(item.id, 100) || `wish-${index + 1}`;
    let id = baseId;
    let duplicate = 2;
    while (ids.has(id)) {
      const suffix = `-${duplicate++}`;
      id = baseId.slice(0, 100 - suffix.length) + suffix;
    }
    ids.add(id);

    return {
      id,
      title,
      category: cleanText(item.category, 35),
      price: cleanText(item.price, 35),
      note: cleanText(item.note, 400),
      url: validLink(cleanText(item.url, 2048)),
      image: isAttachedPhoto(item.image) ? item.image : validLink(cleanText(item.image, 2048), true),
      example: item.example === true,
      received: item.received === true,
    };
  });

  return {
    title: cleanText(data.title, 70) || defaultTitle,
    description: cleanText(data.description, 240),
    items,
  };
}
