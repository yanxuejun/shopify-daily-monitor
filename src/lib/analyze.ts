import type { JsonLdLocation, StoreResult } from "../types";
import { fetchWithTimeout, log, runWithConcurrency } from "./utils";

const CATEGORY_RULES: Array<[string, string[]]> = [
  [
    "美甲个护",
    [
      "nail ", "nails", "nail drill", "acrylic", "builder gel", "cuticle",
      "manicure", "pedicure", "gel polish", "ongle", "uñas",
    ],
  ],
  [
    "美妆护肤",
    [
      "skincare", "skin care", "serum", "clay mask", "spf", "moisturiz",
      "cleanser", "sunscreen", "makeup", "cosmetic", "lipstick", "mascara",
      "beauty", "hair straight", "hair care", "shampoo", "perfume", "fragrance",
      "rostro", "piel", "belleza", "rutina", "soin", "visage", "beauté",
      "face massage", "facial", "brow", "lash", "retinol", "vitamin c",
    ],
  ],
  [
    "宠物用品",
    [
      "cat toy", "dog ", "dogs", "cat ", "cats", "pet ", "pets", "puppy",
      "kitten", "collar", "leash", "catnip", "grooming", "chirpypaw", "paw",
      "perro", "gato", "chien", "chat", "animal",
    ],
  ],
  [
    "汽车用品",
    [
      "car ", "cars", "auto ", "automotive", "vehicle", "windshield", "tire",
      "wheel", "bumper", "seat cover", "dash cam", "vinyl wrap", "carbon 4d",
      "רכב", "מושב לרכב", "גלגלי רכב", "חישוקים", "coche", "voiture",
    ],
  ],
  [
    "运动骑行户外",
    [
      "bike", "bicycle", "cycling", "vélo", "clignotant", "valve", "helmet",
      "fitness", "gym", "workout", "yoga", "camping", "hiking", "outdoor",
      "sport", "running", "golf", "fishing", "ski", "waterproof", "jacket",
    ],
  ],
  [
    "珠宝水晶配饰",
    [
      "crystal", "mineral", "stone", "stones", "gem", "quartz", "obsidian",
      "amethyst", "sodalite", "carving", "jewelry", "jewellery", "necklace",
      "bracelet", "ring", "earring", "pendant", "watch", "sunglasses",
    ],
  ],
  [
    "园艺绿植",
    [
      "seed", "seeds", "bulb", "bulbs", "plant", "plants", "tree", "garden",
      "soil", "flower", "succulent", "bonsai", "planter", "fertilizer",
      "herb", "hoya", "fig tree", "peach tree",
    ],
  ],
  [
    "食品保健",
    [
      "supplement", "vitamin", "protein", "testo", "health", "wellness",
      "tea", "coffee", "snack", "spice", "achar", "pickle", "honey", "food",
      "chocolate", "organic", "gummy", "gummies", "matcha", "diet", "herbal",
    ],
  ],
  [
    "3C数码与照明",
    [
      "led", "flashlight", "headlamp", "work light", "reading light",
      "lighting", "usb-c", "usb ", "rechargeable", "charger", "wireless",
      "bluetooth", "earbuds", "speaker", "phone case", "gadget", "smart",
      "lamp", "camera", "keyboard", "gaming", "electronic",
    ],
  ],
  [
    "家居与小家电",
    [
      "mixer", "blender", "kitchen", "cookware", "mug", "cup", "bottle",
      "pillow", "blanket", "bedding", "curtain", "candle", "decor", "vase",
      "storage", "organizer", "furniture", "sofa", "chair", "bath", "towel",
      "vacuum", "cleaner", "diffuser", "home",
    ],
  ],
  [
    "服饰鞋帽",
    [
      "dress", "shirt", "t-shirt", "tee", "hoodie", "pullover", "fleece",
      "jacket", "coat", "manteau", "cardigan", "skirt", "robe", "blouse",
      "pants", "jeans", "shoes", "sneaker", "boot", "chaussure", "sac",
      "bag", "handbag", "apparel", "fashion", "clothing", "wear", "prêt à porter",
      "vêtement", "quarter-zip", "sweater", "socks", "hat", "cap", "scarf",
      "lingerie", "swimwear", "moda", "ropa",
    ],
  ],
  [
    "母婴玩具",
    [
      "baby", "infant", "toddler", "kids", "child", "toy", "toys", "plush",
      "puzzle", "lego", "stroller", "nursery", "maternity", "doll",
    ],
  ],
  [
    "文创图书",
    [
      "ebook", "e-book", "book", "guide", "journal", "notebook", "planner",
      "poster", "print", "art", "sticker", "stationery", "pen", "canvas",
    ],
  ],
];

const CC_TLD_COUNTRY: Record<string, string> = {
  uk: "英国", de: "德国", fr: "法国", in: "印度", au: "澳大利亚", ca: "加拿大",
  jp: "日本", il: "以色列", cl: "智利", nl: "荷兰", es: "西班牙", it: "意大利",
  nz: "新西兰", sg: "新加坡", br: "巴西", mx: "墨西哥", kr: "韩国", hk: "中国香港",
  tw: "中国台湾", cn: "中国", se: "瑞典", no: "挪威", dk: "丹麦", fi: "芬兰",
  ch: "瑞士", at: "奥地利", be: "比利时", pl: "波兰", pt: "葡萄牙", ie: "爱尔兰",
  ae: "阿联酋", sa: "沙特", za: "南非", ph: "菲律宾", my: "马来西亚", th: "泰国",
  vn: "越南", id: "印度尼西亚",
};

const ISO_COUNTRY_NAMES: Record<string, string> = {
  US: "美国", GB: "英国", UK: "英国", DE: "德国", FR: "法国", CA: "加拿大",
  AU: "澳大利亚", NZ: "新西兰", IN: "印度", IL: "以色列", CL: "智利", SA: "沙特",
  AE: "阿联酋", JP: "日本", KR: "韩国", CN: "中国", HK: "中国香港", TW: "中国台湾",
  SG: "新加坡", MY: "马来西亚", ES: "西班牙", IT: "意大利", NL: "荷兰", BE: "比利时",
  CH: "瑞士", AT: "奥地利", SE: "瑞典", NO: "挪威", DK: "丹麦", FI: "芬兰",
  IE: "爱尔兰", PT: "葡萄牙", PL: "波兰", BR: "巴西", MX: "墨西哥", AR: "阿根廷",
  CO: "哥伦比亚", ZA: "南非", TR: "土耳其", TH: "泰国", PH: "菲律宾", VN: "越南",
  ID: "印度尼西亚", EG: "埃及", KW: "科威特",
};

const US_STATES_FULL = [
  "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado",
  "Connecticut", "Delaware", "Florida", "Georgia", "Hawaii", "Idaho",
  "Illinois", "Indiana", "Iowa", "Kansas", "Kentucky", "Louisiana",
  "Maine", "Maryland", "Massachusetts", "Michigan", "Minnesota",
  "Mississippi", "Missouri", "Montana", "Nebraska", "Nevada",
  "New Hampshire", "New Jersey", "New Mexico", "New York",
  "North Carolina", "North Dakota", "Ohio", "Oklahoma", "Oregon",
  "Pennsylvania", "Rhode Island", "South Carolina", "South Dakota",
  "Tennessee", "Texas", "Utah", "Vermont", "Virginia", "Washington",
  "West Virginia", "Wisconsin", "Wyoming",
];

const US_STATE_CITY_RE =
  /\b([A-Za-z][A-Za-z .'-]{1,25}),\s*(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\b/;

const PHONE_COUNTRY_PREFIXES: Array<[string, string]> = [
  ["+966", "沙特"], ["+972", "以色列"], ["+971", "阿联酋"], ["+852", "中国香港"],
  ["+886", "中国台湾"], ["+86", "中国跨境"], ["+91", "印度"], ["+56", "智利"],
  ["+61", "澳大利亚"], ["+64", "新西兰"], ["+65", "新加坡"], ["+81", "日本"],
  ["+82", "韩国"], ["+49", "德国"], ["+44", "英国"], ["+33", "法国"],
  ["+34", "西班牙"], ["+39", "意大利"], ["+31", "荷兰"], ["+1", "美国/加拿大"],
];

const LANG_NAMES: Record<string, string> = {
  en: "英语", fr: "法语", es: "西语", de: "德语", it: "意语", pt: "葡语",
  nl: "荷兰语", he: "希伯来语", iw: "希伯来语", ar: "阿语", ja: "日语", ko: "韩语",
  zh: "中文", sv: "瑞典语", da: "丹麦语", no: "挪威语", pl: "波兰语", tr: "土耳其语",
  hi: "印地语", ru: "俄语",
};

const CURRENCY_MARKET_MAP: Record<string, [string, string]> = {
  GBP: ["英国（推测）", "英国市场（GBP）"],
  INR: ["印度（推测）", "印度市场（INR）"],
  SAR: ["沙特/中东（推测）", "沙特/中东市场（SAR）"],
  AED: ["阿联酋/中东（推测）", "阿联酋/中东市场（AED）"],
  ILS: ["以色列（推测）", "以色列市场（ILS）"],
  CLP: ["智利（推测）", "智利/拉美市场（CLP）"],
  MXN: ["墨西哥（推测）", "墨西哥市场（MXN）"],
  BRL: ["巴西（推测）", "巴西市场（BRL）"],
  AUD: ["澳大利亚（推测）", "澳大利亚市场（AUD）"],
  NZD: ["新西兰（推测）", "新西兰市场（NZD）"],
  CAD: ["加拿大（推测）", "加拿大市场（CAD）"],
  JPY: ["日本（推测）", "日本市场（JPY）"],
  KRW: ["韩国（推测）", "韩国市场（KRW）"],
  SGD: ["新加坡（推测）", "新加坡市场（SGD）"],
  MYR: ["马来西亚（推测）", "马来西亚市场（MYR）"],
  PHP: ["菲律宾（推测）", "菲律宾市场（PHP）"],
  THB: ["泰国（推测）", "泰国市场（THB）"],
  IDR: ["印度尼西亚（推测）", "印尼市场（IDR）"],
  ZAR: ["南非（推测）", "南非市场（ZAR）"],
  PLN: ["波兰（推测）", "波兰市场（PLN）"],
  SEK: ["瑞典（推测）", "瑞典市场（SEK）"],
  NOK: ["挪威（推测）", "挪威市场（NOK）"],
  DKK: ["丹麦（推测）", "丹麦市场（DKK）"],
  CHF: ["瑞士（推测）", "瑞士市场（CHF）"],
  TRY: ["土耳其（推测）", "土耳其市场（TRY）"],
};

const COUNTRY_PATTERNS: Array<[string, RegExp]> = [
  ["英国", /\b(?:united kingdom|england|scotland|wales|london|manchester|birmingham|companies house)\b/],
  ["德国", /\b(?:germany|deutschland|gmbh|berlin|munich|münchen|hamburg)\b/],
  ["法国", /\b(?:france|paris|lyon|marseille|\bsas\b|\bsarl\b|\bsiret\b)\b/],
  ["澳大利亚", /\b(?:australia|pty\.?\s*ltd|sydney|melbourne|brisbane)\b/],
  ["加拿大", /\b(?:canada|toronto|vancouver|montreal|ontario|alberta|british columbia)\b/],
  ["印度", /\b(?:india|pvt\.?\s*ltd|mumbai|delhi|bengaluru|bangalore|hyderabad|chennai|pune)\b/],
  ["以色列", /\b(?:israel|tel aviv|jerusalem|haifa)\b/],
  ["智利", /\b(?:chile|santiago)\b/],
  ["沙特", /\b(?:saudi arabia|riyadh|jeddah)\b/],
  ["阿联酋", /\b(?:united arab emirates|dubai|abu dhabi)\b/],
  ["荷兰", /\b(?:netherlands|amsterdam|rotterdam|\bb\.?v\.?\b|\bkvk\b)\b/],
  ["西班牙", /\b(?:spain|españa|madrid|barcelona|\bs\.?l\.?\b)\b/],
  ["意大利", /\b(?:italy|italia|milan|milano|rome|roma|\bs\.?r\.?l\.?\b)\b/],
  ["日本", /\b(?:japan|tokyo|osaka|株式会社)\b/],
  ["韩国", /\b(?:south korea|seoul|busan)\b/],
  ["新加坡", /\b(?:singapore|pte\.?\s*ltd)\b/],
];

const LOCALE_RE = /Shopify\.locale\s*=\s*["']([a-zA-Z]{2}(?:-[a-zA-Z]{2})?)["']/i;

export function detectLanguage(
  htmlLang: string,
  body: string,
  sampleText: string
): string {
  let lang = (htmlLang ?? "").trim();
  if (!lang) {
    const m = body.match(LOCALE_RE);
    if (m) lang = m[1].trim();
  }
  if (lang) {
    const parts = lang.toLowerCase().split("-");
    return parts.length >= 2 ? `${parts[0]}-${parts[1].toUpperCase()}` : parts[0];
  }
  if (/[\u0590-\u05FF]/.test(sampleText)) return "he";
  if (/[\u0600-\u06FF]/.test(sampleText)) return "ar";
  if (/[\u3040-\u30FF]/.test(sampleText)) return "ja";
  if (/[\uAC00-\uD7AF]/.test(sampleText)) return "ko";
  const lower = sampleText.toLowerCase();
  if (/[àâçéèêëîïôùûüÿœ]/.test(lower)) return "fr";
  if (/[áéíóúñ¿¡]/.test(lower)) return "es";
  if (/[äöüß]/.test(lower)) return "de";
  return "en";
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractHardCountry(
  text: string,
  jsonldLoc: JsonLdLocation
): { country: string; isHard: boolean } {
  const rawC = (jsonldLoc.addressCountry ?? "").trim();
  const region = (jsonldLoc.addressRegion ?? "").trim();
  if (rawC) {
    const upper = rawC.toUpperCase();
    let cName = ISO_COUNTRY_NAMES[upper];
    if (!cName) {
      const lower = rawC.toLowerCase();
      if (lower.includes("united states") || lower === "usa") cName = "美国";
      else if (lower.includes("united kingdom") || lower.includes("great britain")) cName = "英国";
      else if (lower.includes("china")) cName = "中国跨境";
      else if (lower.includes("hong kong")) cName = "中国香港";
      else if (lower.includes("germany") || lower.includes("deutschland")) cName = "德国";
      else if (lower.includes("france")) cName = "法国";
      else if (lower.includes("australia")) cName = "澳大利亚";
      else if (lower.includes("canada")) cName = "加拿大";
      else if (lower.includes("india")) cName = "印度";
      else if (lower.includes("israel")) cName = "以色列";
      else if (lower.includes("chile")) cName = "智利";
      else if (lower.includes("saudi")) cName = "沙特";
    }
    if (cName) {
      return {
        country: region && region.length <= 20 ? `${cName}（${region}）` : cName,
        isHard: true,
      };
    }
  }

  if (!text) return { country: "", isHard: false };
  const textLower = text.toLowerCase();
  if (
    ["shenzhen", "guangzhou", "hangzhou", "yiwu", "shanghai", "beijing", "ningbo", "xiamen", "china"].some(
      (kw) => textLower.includes(kw)
    ) &&
    !textLower.includes("hong kong")
  ) {
    return { country: "中国跨境", isHard: true };
  }
  if (textLower.includes("hong kong") || textLower.includes("hk limited")) {
    return { country: "中国香港", isHard: true };
  }
  if (textLower.includes("united states") || /\bU\.?S\.?A\.?\b/.test(text)) {
    for (const st of US_STATES_FULL) {
      if (textLower.includes(st.toLowerCase())) {
        return { country: `美国（${st}）`, isHard: true };
      }
    }
    return { country: "美国", isHard: true };
  }

  const stateMatch = text.match(US_STATE_CITY_RE);
  if (stateMatch) {
    return { country: `美国（${stateMatch[2]}）`, isHard: true };
  }
  for (const st of US_STATES_FULL) {
    if (new RegExp(`\\b${escapeRegExp(st)}\\b`).test(text)) {
      if (
        ["Washington", "Georgia", "Virginia", "Indiana", "Montana"].includes(st) &&
        !text.includes(",")
      ) {
        continue;
      }
      return { country: `美国（${st}）`, isHard: true };
    }
  }

  for (const [label, pat] of COUNTRY_PATTERNS) {
    if (pat.test(textLower)) return { country: label, isHard: true };
  }

  const telSource = `${jsonldLoc.telephone ?? ""} ${text}`;
  for (const [prefix, label] of PHONE_COUNTRY_PREFIXES) {
    if (new RegExp(`${escapeRegExp(prefix)}[\\s\\-()]*\\d`).test(telSource)) {
      return { country: label, isHard: true };
    }
  }

  if (/\b(?:llc|inc\.?|corp\.?)\b/.test(textLower)) {
    return { country: "美国（公司后缀推断）", isHard: false };
  }
  if (/\bltd\.?\b/.test(textLower)) {
    return { country: "英国/英联邦（公司后缀推断）", isHard: false };
  }
  return { country: "", isHard: false };
}

export function classifyCategory(combinedLower: string): string {
  let bestCat = "综合百货";
  let bestHits = 0;
  for (const [cat, keywords] of CATEGORY_RULES) {
    let hits = 0;
    for (const kw of keywords) {
      if (combinedLower.includes(kw)) hits++;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestCat = cat;
    }
  }
  return bestCat;
}

function getCcTld(domain: string): string {
  const parts = domain.toLowerCase().replace(/\.+$/, "").split(".");
  if (parts.length >= 2) {
    const tld = parts[parts.length - 1];
    if (tld.length === 2 && tld in CC_TLD_COUNTRY) return tld;
  }
  return "";
}

function shortProductName(name: string, limit = 26): string {
  const clean = name.replace(/\s+/g, " ").trim();
  if (clean.length > limit) return `${clean.slice(0, limit - 3).trimEnd()}...`;
  return clean;
}

export interface AnalyzeInput {
  domain: string;
  title: string;
  description: string;
  currency: string;
  language: string;
  productCount: number;
  priceRange: string;
  pixels: string[];
  sampleProducts: string[];
  productTypes: string[];
  extraKeywords?: string;
  evidenceText?: string;
  jsonldLoc?: JsonLdLocation;
  shopifyCountry?: string;
  hasMultiMarket?: boolean;
}

export interface AnalyzeOutput {
  category: string;
  productSummary: string;
  brandCountry: string;
  targetMarket: string;
  commentary: string;
  isHardCountry: boolean;
}

export function analyzeStore(input: AnalyzeInput): AnalyzeOutput {
  const jsonldLoc = input.jsonldLoc ?? {};
  const combinedLower = [
    input.title,
    input.description,
    input.productTypes.join(" "),
    input.sampleProducts.join(" "),
    input.extraKeywords ?? "",
  ]
    .join(" ")
    .toLowerCase();

  const category = classifyCategory(combinedLower);

  const uniqueSamples: string[] = [];
  const seenSamples = new Set<string>();
  for (const p of input.sampleProducts) {
    const short = shortProductName(p, 26);
    if (short && !seenSamples.has(short.toLowerCase())) {
      seenSamples.add(short.toLowerCase());
      uniqueSamples.push(short);
    }
  }
  const productSummary =
    uniqueSamples.length > 0
      ? `${category}（主打 ${uniqueSamples.slice(0, 2).join("、")} 等，共 ${input.productCount} 款）`
      : `${category}（共 ${input.productCount} 款）`;

  const { country: hardCountry, isHard } = extractHardCountry(
    `${input.title} ${input.description} ${input.evidenceText ?? ""}`,
    jsonldLoc
  );
  const cctld = getCcTld(input.domain);
  const langBase = (input.language || "en").toLowerCase().split("-")[0];
  const langLabel = LANG_NAMES[langBase] ?? (langBase ? langBase.toUpperCase() : "英语");
  const curUpper = (input.currency || "").toUpperCase();

  let brandCountry: string;
  if (isHard && hardCountry) {
    brandCountry = hardCountry;
  } else if (cctld) {
    brandCountry = `${CC_TLD_COUNTRY[cctld]}（域名后缀）`;
  } else if (curUpper === "EUR") {
    if (langBase === "fr") brandCountry = "法国/欧洲（推测）";
    else if (langBase === "de") brandCountry = "德国/欧洲（推测）";
    else if (langBase === "es") brandCountry = "西班牙/欧洲（推测）";
    else if (langBase === "it") brandCountry = "意大利/欧洲（推测）";
    else if (langBase === "nl") brandCountry = "荷兰/欧洲（推测）";
    else brandCountry = "欧洲地区（推测）";
  } else if (
    curUpper === "CLP" ||
    (langBase === "es" && ["CLP", "ARS", "PEN"].includes(curUpper))
  ) {
    brandCountry = "智利/拉美（推测）";
  } else if (curUpper in CURRENCY_MARKET_MAP) {
    brandCountry = CURRENCY_MARKET_MAP[curUpper][0];
  } else if (hardCountry) {
    brandCountry = hardCountry;
  } else if (input.shopifyCountry && input.shopifyCountry in ISO_COUNTRY_NAMES) {
    brandCountry = `${ISO_COUNTRY_NAMES[input.shopifyCountry]}（站点配置）`;
  } else {
    brandCountry = "待确认（偏向美国/英语区）";
  }

  const evLower = `${input.title} ${input.description} ${input.evidenceText ?? ""}`.toLowerCase();
  const usShip =
    /(?:free\s+(?:standard\s+)?shipping\s+(?:across|in|to)\s+(?:the\s+)?u\.?s\.?|u\.?s\.?\s+orders|ships?\s+from\s+(?:the\s+)?u\.?s\.?)/.test(
      evLower
    );
  const ukShip =
    /(?:uk\s+delivery|shipping\s+(?:across|in|to)\s+(?:the\s+)?uk|royal mail)/.test(
      evLower
    );
  const globalShip =
    /(?:worldwide\s+shipping|international\s+shipping|ships?\s+worldwide)/.test(
      evLower
    );

  let targetMarket: string;
  if (input.hasMultiMarket || globalShip) {
    targetMarket = `欧美多国/全球（${curUpper || "多币种"}，支持多地区/国际配送）`;
  } else if (usShip) {
    targetMarket = `美国本土（${curUpper || "USD"}，提及美国配送）`;
  } else if (ukShip || curUpper === "GBP") {
    targetMarket = `英国市场（${curUpper || "GBP"}）`;
  } else if (curUpper === "EUR") {
    if (langBase === "fr") targetMarket = "法语欧洲市场（EUR/法语）";
    else if (langBase === "de") targetMarket = "德语欧洲市场（EUR/德语）";
    else if (langBase === "es") targetMarket = "西语欧洲市场（EUR/西语）";
    else if (langBase === "it") targetMarket = "意语欧洲市场（EUR/意语）";
    else if (langBase === "nl") targetMarket = "荷语欧洲市场（EUR/荷语）";
    else targetMarket = `欧洲市场（EUR/${langLabel}）`;
  } else if (curUpper in CURRENCY_MARKET_MAP) {
    const baseMarket = CURRENCY_MARKET_MAP[curUpper][1];
    if (langBase !== "en" && langBase !== "" && !baseMarket.includes(langLabel)) {
      targetMarket = `${baseMarket.slice(0, -1)}/${langLabel}）`;
    } else {
      targetMarket = baseMarket;
    }
  } else if (curUpper === "USD") {
    if (langBase === "fr") targetMarket = "法语市场/跨境（USD/法语）";
    else if (langBase === "es") targetMarket = "西语市场/北美拉美（USD/西语）";
    else if (langBase === "he") targetMarket = "以色列/英语区（USD/希伯来语）";
    else if (langBase === "ar") targetMarket = "中东市场（USD/阿语）";
    else targetMarket = "北美/英语区市场（USD）";
  } else {
    targetMarket = `${langLabel}市场（${curUpper || "币种未知"}）`;
  }

  const pricePart =
    input.priceRange && input.priceRange !== "-" ? `，客单价 ${input.priceRange}` : "";
  let marketingPart: string;
  if (input.pixels.length > 0) {
    const pxText = input.pixels.slice(0, 3).join("/");
    marketingPart =
      input.pixels.length >= 2
        ? `已部署 ${pxText} 等像素，具备明确投流意向`
        : `已部署 ${pxText} 像素，开始搭建营销追踪`;
  } else {
    marketingPart = "暂未检测到广告像素，偏自然流量或刚上线阶段";
  }

  const commentary = `主营${category}${pricePart}；品牌归属${brandCountry}，面向${targetMarket}，${marketingPart}。`;
  return {
    category,
    productSummary,
    brandCountry,
    targetMarket,
    commentary,
    isHardCountry: isHard,
  };
}

export async function enrichCommentariesWithLlm(
  stores: StoreResult[],
  apiKey?: string,
  baseUrl = "https://api.openai.com/v1",
  model = "gpt-4o-mini"
): Promise<StoreResult[]> {
  const key = (apiKey ?? "").trim();
  if (!key || stores.length === 0) return stores;

  const endpoint = `${baseUrl.trim().replace(/\/+$/, "")}/chat/completions`;
  log(`检测到 LLM_API_KEY，使用 ${model} 精炼 ${stores.length} 个站点的中文点评...`);

  await runWithConcurrency(stores, 5, async (store) => {
    const prompt = [
      "你是跨境电商独立站分析师。请基于以下信息用简短中文输出 JSON：",
      '{"product_summary":"...","brand_country":"...","target_market":"...","commentary":"一句话综合点评"}',
      `域名: ${store.domain}`,
      `标题: ${store.title}`,
      `描述: ${store.description}`,
      `语言: ${store.language}`,
      `币种: ${store.currency}`,
      `价格区间: ${store.priceRange}`,
      `示例商品: ${store.sampleProducts.join(" / ")}`,
      `像素: ${store.pixels.join(", ") || "无"}`,
      `初步判断: 品牌=${store.brandCountry} | 市场=${store.targetMarket} | 品类=${store.category}`,
    ].join("\n");

    try {
      const resp = await fetchWithTimeout(
        endpoint,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: model.trim() || "gpt-4o-mini",
            messages: [{ role: "user", content: prompt }],
            temperature: 0.2,
            response_format: { type: "json_object" },
          }),
        },
        25_000
      );
      if (!resp.ok) return;
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content;
      if (!content) return;
      const parsed = JSON.parse(content) as Record<string, unknown>;
      if (parsed.product_summary) {
        store.productSummary = String(parsed.product_summary).trim().slice(0, 120);
      }
      if (parsed.brand_country) {
        store.brandCountry = String(parsed.brand_country).trim().slice(0, 60);
      }
      if (parsed.target_market) {
        store.targetMarket = String(parsed.target_market).trim().slice(0, 80);
      }
      if (parsed.commentary) {
        store.commentary = String(parsed.commentary).trim().slice(0, 200);
      }
    } catch {
      // LLM 精炼失败不影响主流程，保留内置规则点评
    }
  });

  return stores;
}
