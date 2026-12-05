// 商品ページと短縮リンクだけを許可し、アカウント画面等を誤って開かない。
function amazonHost(host) {
  const stores = ["co.jp", "com", "co.uk", "de", "fr", "it", "es", "ca", "com.au", "in", "com.br", "com.mx", "nl", "se", "pl", "com.be", "ie", "com.tr", "ae", "sa", "sg", "eg", "co.za"];
  return stores.some(suffix => host === `amazon.${suffix}` || host === `www.amazon.${suffix}` || host === `m.amazon.${suffix}`);
}
export function amazonUrl(value, allowShort = true) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  const store = amazonHost(host);
  const short = allowShort && ((host === "amzn.to" && /^\/[A-Za-z0-9]+\/?$/.test(url.pathname)) || (host === "a.co" && /^\/d\/[A-Za-z0-9]+\/?$/.test(url.pathname)));
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !(short || (store && /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN)\/[A-Z0-9]{10}(?:[/?]|$)/i.test(url.pathname)))) {
    throw new Error("AMAZON_PRODUCT_URL_REQUIRED: Amazonの商品URLまたはamzn.to/a.coの商品短縮リンクを指定してください。");
  }
  url.hash = "";
  return url.href;
}

// executeScriptへ渡すため、DOM抽出に必要な処理はこの関数内に閉じる。
export function extractAmazonProduct() {
  const clean = text => String(text || "").replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  const visible = el => Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility === "visible" && getComputedStyle(el).display !== "none");
  const text = el => visible(el) ? clean(el.innerText) : "";
  const first = selectors => {
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) { const value = text(el); if (value) return value; }
    }
    return null;
  };
  const limited = (value, max) => value ? value.slice(0, max) : null;
  const body = clean(document.body?.innerText);
  const title = first(["#productTitle", "#title h1", "#ebooksProductTitle"]);
  let status = title ? "ok" : "not_product";
  if (!title && (document.querySelector('form[action*="validateCaptcha"], #captchacharacters') || /Enter the characters you see below|文字を入力してください|ロボットではないこと|Click the button below to continue shopping/i.test(body))) status = "captcha_required";
  else if (!title && /\/ap\/(?:signin|cvf)/.test(location.pathname)) status = "login_required";
  else if (!title && /ページが見つかりません|Sorry! We couldn't find that page|入力されたウェブアドレス/.test(body)) status = "not_found";

  // 現在商品の価格領域に限定する。参考価格・単価・非表示の別種類を除外する。
  const prices = [];
  const groups = [
    ["#corePriceDisplay_desktop_feature_div", "main"], ["#corePrice_feature_div", "main"],
    ["#corePrice_desktop", "main"], ["#apex_desktop .priceToPay", "main"],
    ["#priceblock_ourprice", "main"], ["#priceblock_dealprice", "main"], ["#price_inside_buybox", "buybox"],
    ["#newBuyBoxPrice", "buybox"], ["#sns-base-price", "subscription"],
  ];
  for (const [selector, kind] of groups) {
    for (const root of document.querySelectorAll(selector)) {
      if (!visible(root)) continue;
      const nodes = root.matches(".a-price") ? [root] : [...root.querySelectorAll(".a-price")];
      if (!nodes.length && /priceblock_|price_inside_buybox|newBuyBoxPrice|sns-base-price/.test(selector)) nodes.push(root);
      for (const el of nodes) {
        if (!visible(el) || el.closest(".a-text-price, .a-price-unit, [data-a-strike='true']") || el.matches("[data-a-strike='true']")) continue;
        const amount = clean(el.querySelector(".a-offscreen")?.textContent) || text(el).replace(/\n/g, "");
        if (!/[¥￥$€£₹]|(?:円|USD|JPY|EUR|GBP)/.test(amount)) continue;
        const priceKind = el.closest("#snsAccordionRowMiddle, #snsAccordionRow, #subscribeAndSave, #sns_feature_div") ? "subscription" : kind;
        const context = limited(text(root), 1000);
        if (!prices.some(p => p.display === amount && p.kind === priceKind)) prices.push({ display: amount, kind: priceKind, source: selector, context });
      }
    }
  }
  const main = [...new Set(prices.filter(p => p.kind === "main").map(p => p.display))];
  const buybox = [...new Set(prices.filter(p => p.kind === "buybox").map(p => p.display))];
  const candidates = main.length ? main : buybox;
  const priceStatus = candidates.length === 1 ? "displayed" : candidates.length > 1 ? "ambiguous" : "not_displayed";
  const currentPrice = priceStatus === "displayed" ? candidates[0] : null;

  // 説明・仕様は商品本体の既知領域だけから取得し、画像内の文字はaltに分ける。
  const features = [...document.querySelectorAll("#feature-bullets li, #featurebullets_feature_div li")].map(text).filter(Boolean);
  const fullDescription = first(["#productDescription"]);
  const description = limited(fullDescription, 18000);
  const specifications = [];
  for (const row of document.querySelectorAll("#productDetails_techSpec_section_1 tr, #productDetails_techSpec_section_2 tr, #productDetails_detailBullets_sections1 tr, #productOverview_feature_div tr")) {
    const label = text(row.querySelector("th, td:first-child"));
    const value = text(row.querySelector("td:last-child"));
    if (label && value && label !== value && !specifications.some(s => s.label === label && s.value === value)) specifications.push({ label, value });
  }
  const detailBullets = limited(first(["#detailBullets_feature_div"]), 12000);
  const variants = [...document.querySelectorAll('[id^="variation_"]')].filter(visible).map(el => ({
    dimension: el.id.replace("variation_", ""),
    selected: clean(el.querySelector(".selection")?.innerText) || [...el.querySelectorAll(".a-button-selected, option:checked")].map(text).filter(Boolean).join(" / ") || null,
    context: limited(text(el), 1200),
  }));
  const fullEnhanced = first(["#aplus", "#aplus_feature_div"]);
  const enhancedDescription = limited(fullEnhanced, 24000);
  const imageDescriptions = [...new Set([...document.querySelectorAll("#productDescription img[alt], #aplus img[alt], #aplus_feature_div img[alt]")].filter(visible).map(el => clean(el.alt)).filter(t => t.length > 8))].slice(0, 30);
  const availability = first(["#availability", "#outOfStock", "#availabilityInsideBuyBox_feature_div"]);
  // お届け先住所を含む購入欄全体は返さず、販売元・配送予定・割引の表示を選ぶ。
  const purchaseContext = [first(["#tabular-buybox", "#merchantInfo", "#shipsFromSoldBy_feature_div"]),
    first(["#mir-layout-DELIVERY_BLOCK-slot-PRIMARY_DELIVERY_MESSAGE_LARGE"]),
    first(["#coupon_feature_div", "#promoPriceBlockMessage_feature_div"]), first(["#loyalty-points_feature_div"])].filter(Boolean).join("\n") || null;
  const asin = location.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN)\/([A-Z0-9]{10})(?:[/?]|$)/i)?.[1]?.toUpperCase() || null;
  const missingFields = [];
  if (!title) missingFields.push("title");
  if (!currentPrice) missingFields.push("currentPrice");
  if (!features.length && !description && !enhancedDescription && !imageDescriptions.length) missingFields.push("description");
  if (!specifications.length && !detailBullets) missingFields.push("specifications");
  return { status, url: location.href, asin, title, retrievedAt: new Date().toISOString(), priceStatus, currentPrice, prices,
    features: [...new Set(features)], description, enhancedDescription, imageDescriptions, specifications, detailBullets,
    variants, availability, purchaseContext, missingFields,
    imageTextCoverage: "visible_text_and_image_alt_only",
    truncatedFields: [...(fullDescription?.length > 18000 ? ["description"] : []), ...(fullEnhanced?.length > 24000 ? ["enhancedDescription"] : [])],
    ...(status !== "ok" ? { pageMessage: body.slice(0, 1200) } : {}),
  };
}

export async function readAmazonInTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  amazonUrl(tab.url, false);
  const results = await chrome.scripting.executeScript({ target: { tabId }, world: "ISOLATED", func: extractAmazonProduct });
  if (!results[0]?.result) throw new Error("AMAZON_READ_FAILED: 商品情報の抽出結果がありません。");
  return results[0].result;
}

export async function readAmazonProduct(payload) {
  const url = amazonUrl(payload.url);
  const tab = await chrome.tabs.create({ url, active: false });
  let keepTab = false;
  let result;
  try {
    // 読込途中の空DOMを価格なしと判定しない。入力や認証の自動操作は行わない。
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) {
      const state = await chrome.tabs.get(tab.id);
      if (state.status === "complete") {
        const finalUrl = new URL(state.url);
        if (finalUrl.protocol !== "https:" || !amazonHost(finalUrl.hostname) || finalUrl.port || finalUrl.username || finalUrl.password) throw new Error("AMAZON_REDIRECT_REJECTED: Amazon以外への転送は読み取りません。");
        if (/^\/ap\/(signin|cvf)/.test(finalUrl.pathname)) {
          result = { status: "login_required", url: state.url, retrievedAt: new Date().toISOString(), currentPrice: null, priceStatus: "not_displayed", missingFields: ["title", "currentPrice", "description"] };
        } else if (/^\/errors\/validateCaptcha/.test(finalUrl.pathname)) {
          result = { status: "captcha_required", url: state.url, retrievedAt: new Date().toISOString(), currentPrice: null, priceStatus: "not_displayed", missingFields: ["title", "currentPrice", "description"] };
        } else { result = await readAmazonInTab(tab.id); }
        if (result.status !== "not_product") break;
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    if (!result) throw new Error("AMAZON_LOAD_TIMEOUT: 商品ページの読込が完了しませんでした。");
    keepTab = result.status === "captcha_required" || result.status === "login_required";
    return { ...result, tabId: keepTab ? tab.id : null, tabKeptForUserAction: keepTab };
  } finally {
    // 自分が作ったタブだけを片付ける。認証が必要なら画面を残して本人へ渡す。
    if (!keepTab) await chrome.tabs.remove(tab.id);
  }
}
