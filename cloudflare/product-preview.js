import { cleanText, validLink } from "../wishlist-data.js";

const metadataNames = new Set([
  "og:title", "og:type", "og:image", "og:image:secure_url", "twitter:image",
  "product:price:amount", "product:price:currency", "og:price:amount", "og:price:currency",
]);
const reservedDomains = new Set([
  "arpa", "example", "home", "internal", "invalid", "lan", "local", "localdomain", "localhost", "onion", "test",
]);

export function productUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return null;

  try {
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, "");
    const suffix = host.split(".").at(-1);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    if (!host.includes(".") || !/^[a-z0-9.-]+$/.test(host) || !/^[a-z]/.test(suffix) || reservedDomains.has(suffix)) {
      return null;
    }
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

async function fetchPage(source, accept, signal) {
  let url = source;
  for (let redirects = 0; url && redirects <= 3; redirects += 1) {
    const response = await fetch(url, {
      redirect: "manual",
      headers: { "Accept": accept, "User-Agent": "Wishbook link preview/1.0" },
      signal,
    });
    if (response.ok) return { url, response };

    await response.body?.cancel();
    const location = response.headers.get("Location");
    if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return null;
    url = productUrl(new URL(location, url).href);
  }
  return null;
}

async function readPrefix(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let remaining = limit;
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.length;
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function collectProducts(value, products, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8 || products.length >= 100) return;
  if (Array.isArray(value)) {
    for (const child of value) collectProducts(child, products, depth + 1);
    return;
  }
  const types = [value["@type"]].flat().filter((entry) => typeof entry === "string");
  if (types.some((type) => /(?:^|[/#])Product(?:Group)?$/.test(type))) products.push(value);
  for (const key of ["@graph", "mainEntity", "hasVariant"]) {
    collectProducts(value[key], products, depth + 1);
  }
}

function elementText(write, limit = 1024) {
  let text = "";
  let tooLong = false;
  return {
    element(element) {
      text = "";
      tooLong = false;
      element.onEndTag(() => {
        if (!tooLong) write(text);
      });
    },
    text(chunk) {
      if (text.length + chunk.text.length > limit) tooLong = true;
      if (!tooLong) text += chunk.text;
    },
  };
}

function isAmazonCanadaListing(url) {
  return /^(?:www\.)?amazon\.ca\.?$/.test(url.hostname)
    && /\/(?:dp|gp\/product|gp\/aw\/d)\/[a-z0-9]{10}(?:\/|$)/i.test(url.pathname);
}

function canadianPrice(text) {
  const match = /^(?:CAD|CDN|CA|C)?\$\s*(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{2}))?$/i.exec(text.trim());
  if (!match) return "";
  return [match[1].replace(/,/g, ""), match[2]].filter(Boolean).join(".");
}

function collectAmazonListing(rewriter) {
  const listing = {};
  let regularOfferDepth = 0;
  const visiblePrices = [
    "#corePriceDisplay_desktop_feature_div .priceToPay .a-offscreen",
    "#corePrice_feature_div .priceToPay .a-offscreen",
    "#corePriceDisplay_desktop_feature_div .apex-pricetopay-value .a-offscreen",
    "#corePrice_feature_div .apex-pricetopay-value .a-offscreen",
    "span#priceblock_ourprice",
    "span#priceblock_dealprice",
  ];
  rewriter
    .on("span#productTitle", elementText((title) => {
      listing.title ||= field(title.split(/\s+\|\s+/)[0], 100);
    }))
    .on("img#landingImage", {
      element(image) {
        listing.images ??= [image.getAttribute("data-old-hires"), image.getAttribute("src")];
      },
    })
    .on('[id*="primeSavingsUpsellAccordionRow"]', {
      element() { listing.hasPrimeOffer = true; },
    })
    .on('[id^="newAccordionRow"], #apex_desktop_newAccordionRow', {
      element(row) {
        regularOfferDepth += 1;
        row.onEndTag(() => { regularOfferDepth -= 1; });
      },
    })
    .on(
      visiblePrices.join(", "),
      elementText((value) => {
        const price = canadianPrice(value);
        if (regularOfferDepth) listing.regularPrice ||= price;
        else listing.mainPrice ||= price;
      }),
    )
    .on(".twister-plus-buying-options-price-data", elementText((text) => {
      let offers;
      try {
        offers = JSON.parse(text)?.desktop_buybox_group_1;
      } catch {
        return;
      }
      if (!Array.isArray(offers)) return;
      if (offers.some((offer) => offer?.buyingOptionType === "PRIME_SAVINGS_UPSELL")) listing.hasPrimeOffer = true;
      const regular = offers.find((offer) => offer?.buyingOptionType === "NEW"
        && offer.locale === "en-CA" && offer.currencySymbol === "$"
        && Number.isFinite(offer.priceAmount) && offer.priceAmount >= 0);
      if (regular) listing.regularPrice = String(regular.priceAmount);
    }, 20_000));
  return listing;
}

async function readMetadata(source, signal) {
  const result = await fetchPage(source, "text/html, application/xhtml+xml", signal);
  if (!result) return null;
  const { url, response } = result;
  if (!/^(text\/html|application\/xhtml\+xml)\b/i.test(response.headers.get("Content-Type") ?? "")) {
    await response.body?.cancel();
    return null;
  }

  const html = await readPrefix(response, 2_000_000);
  const meta = new Map();
  const products = [];

  const rewriter = new HTMLRewriter()
    .on("meta[content]", {
      element(element) {
        const name = (element.getAttribute("property") ?? element.getAttribute("name"))?.toLowerCase();
        if (metadataNames.has(name) && !meta.has(name)) {
          meta.set(name, element.getAttribute("content"));
        }
      },
    })
    .on('script[type="application/ld+json"]', elementText((script) => {
      try {
        collectProducts(JSON.parse(script), products);
      } catch {
        // A page can contain invalid structured data alongside usable metadata.
      }
    }, 300_000));
  const amazon = isAmazonCanadaListing(url) ? collectAmazonListing(rewriter) : null;

  await rewriter
    .transform(new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }))
    .text();

  return { url, meta, products, amazon };
}

async function readShopifyProduct(source, signal) {
  if (!/^(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/products\/[a-z0-9-]+\/?$/i.test(source.pathname)) return null;
  const url = new URL(source);
  url.pathname = url.pathname.replace(/\/$/, "") + ".js";
  const variant = url.searchParams.get("variant");
  url.search = "";
  if (variant) url.searchParams.set("variant", variant);

  const result = await fetchPage(url, "application/json, text/javascript", signal);
  if (!result) return null;
  const { response } = result;
  if (!/^(application|text)\/(json|javascript)\b/i.test(response.headers.get("Content-Type") ?? "")) {
    await response.body?.cancel();
    return null;
  }
  const product = JSON.parse(await readPrefix(response, 1_000_000));
  return typeof product?.title === "string" && Array.isArray(product.variants) ? product : null;
}

function linkedVariant(value, variant, base) {
  if (!variant || typeof value !== "string") return false;
  try {
    return new URL(value, base).searchParams.get("variant") === variant;
  } catch {
    return false;
  }
}

function selectOffer(product, variant, base) {
  const offers = [product?.offers].flat().filter((offer) => offer && typeof offer === "object");
  const exact = offers.find((offer) => linkedVariant(offer.url, variant, base));
  return exact ?? (offers.length === 1 ? offers[0] : null);
}

function sourceImage(value, base) {
  const images = Array.isArray(value) ? value : [value];
  for (const entry of images) {
    const raw = typeof entry === "string" ? entry : entry?.contentUrl ?? entry?.url ?? entry?.src;
    if (typeof raw !== "string" || !raw.trim()) continue;
    try {
      const url = validLink(new URL(raw, base).href, true);
      if (url && url.length <= 2048) return url;
    } catch {
      continue;
    }
  }
  return "";
}

function money(value, currency) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value.trim()))) {
    return "";
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return "";

  const code = cleanText(currency, 3).toUpperCase();
  const options = /^[A-Z]{3}$/.test(code) && String(currency).trim().length === 3
    ? { style: "currency", currency: code, currencyDisplay: "code" }
    : { maximumFractionDigits: 2, minimumFractionDigits: 2 };
  return new Intl.NumberFormat("en", options).format(amount).replace(/\s+/g, " ");
}

function field(value, length) {
  return typeof value === "string" ? cleanText(value.replace(/\s+/g, " "), length) : "";
}

export async function previewProduct(source) {
  const signal = AbortSignal.timeout(8_000);
  const [page, shopify] = await Promise.all([
    readMetadata(source, signal).catch(() => null),
    readShopifyProduct(source, signal).catch(() => null),
  ]);

  const base = page?.url ?? source;
  const variantId = source.searchParams.get("variant");
  const match = shopify?.variants.find((variant) => String(variant?.id) === variantId);
  const variant = match ?? (!variantId && shopify?.variants.length === 1 ? shopify.variants[0] : null);
  const product = page?.products.find((entry) => linkedVariant(entry.url ?? entry["@id"], variantId, base))
    ?? page?.products[0];
  const meta = page?.meta ?? new Map();
  const amazon = page?.amazon;
  const amazonPrice = amazon?.regularPrice || (amazon?.hasPrimeOffer ? "" : amazon?.mainPrice);
  const offer = selectOffer(product, variantId, base);
  const priceDetails = offer?.priceSpecification;
  const currency = amazonPrice ? "CAD" : (meta.get("product:price:currency") ?? meta.get("og:price:currency")
    ?? offer?.priceCurrency ?? priceDetails?.priceCurrency);
  const exactPrice = offer?.price ?? priceDetails?.price
    ?? (offer?.lowPrice === offer?.highPrice ? offer?.lowPrice : undefined);
  const openPrice = exactPrice ?? meta.get("product:price:amount") ?? meta.get("og:price:amount");
  const pagePrice = amazonPrice || (amazon?.hasPrimeOffer ? undefined : openPrice);
  const shopifyPrice = variant?.price ?? (shopify?.price_varies === false ? shopify.price : undefined);
  const title = field(shopify?.title || amazon?.title || product?.name || meta.get("og:title"), 100);
  const image = sourceImage([
    variant?.featured_image,
    ...(amazon?.images ?? []),
    ...(Array.isArray(product?.image) ? product.image : [product?.image]),
    shopify?.featured_image, shopify?.images?.[0], meta.get("og:image:secure_url"),
    meta.get("og:image"), meta.get("twitter:image"),
  ], base);

  const productType = meta.get("og:type")?.toLowerCase();
  if (!title || !(shopify || product || amazon?.title || productType === "product" || pagePrice !== undefined || image)) {
    return null;
  }

  const label = variant?.public_title || variant?.title;
  const category = shopify?.type || product?.category;
  const price = shopify && (variant || variantId || shopify?.price_varies)
    ? (typeof shopifyPrice === "number" ? money(shopifyPrice / 100, currency) : "")
    : money(typeof shopifyPrice === "number" ? shopifyPrice / 100 : pagePrice, currency);
  let notice = "";
  if (variantId && shopify && !match) {
    notice = "The store did not return that variant. Check the options on the product page.";
  } else if (amazon?.hasPrimeOffer) {
    notice = amazonPrice
      ? "Amazon also lists a Prime offer. The imported price is the regular offer."
      : "Amazon lists a Prime offer. Check the product page for your price.";
  }

  return {
    title,
    image,
    price: field(price, 35),
    category: field(category?.name ?? category, 35),
    note: label === "Default Title" ? "" : field(label, 400),
    notice,
  };
}
