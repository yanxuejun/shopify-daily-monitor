-- Shopify Daily Monitor D1 Schema

CREATE TABLE IF NOT EXISTS stores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discovered_date TEXT NOT NULL,
  discovered_at TEXT NOT NULL,
  domain TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  title TEXT,
  description TEXT,
  category TEXT,
  product_summary TEXT,
  brand_country TEXT,
  target_market TEXT,
  commentary TEXT,
  language TEXT,
  currency TEXT,
  product_count INTEGER DEFAULT 0,
  products_with_images INTEGER DEFAULT 0,
  products_source TEXT,
  price_range TEXT,
  pixels TEXT,
  has_policy INTEGER DEFAULT 0,
  has_domain_email INTEGER DEFAULT 0,
  score INTEGER DEFAULT 0,
  tier TEXT,
  sample_products TEXT,
  product_types TEXT
);

CREATE TABLE IF NOT EXISTS daily_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_date TEXT NOT NULL,
  ran_at TEXT NOT NULL,
  lookback_days TEXT,
  scanned_count INTEGER DEFAULT 0,
  dns_matched_count INTEGER DEFAULT 0,
  verified_count INTEGER DEFAULT 0,
  high_intent_count INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS weekly_traffic_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_date TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  domain TEXT NOT NULL,
  is_alive INTEGER DEFAULT 0,
  http_status INTEGER DEFAULT 0,
  tranco_rank INTEGER,
  crux_rank INTEGER,
  majestic_rank INTEGER,
  majestic_ref_subnets INTEGER,
  crux_api_hit INTEGER DEFAULT 0,
  crux_origin TEXT,
  crux_phone_pct REAL,
  crux_desktop_pct REAL,
  crux_tablet_pct REAL,
  crux_lcp_p75 INTEGER,
  traffic_tier TEXT,
  estimated_traffic TEXT,
  traffic_score INTEGER DEFAULT 0,
  current_product_count INTEGER DEFAULT 0,
  product_delta INTEGER DEFAULT 0,
  latest_product_update TEXT,
  current_pixels TEXT,
  new_pixels TEXT,
  review_apps TEXT,
  notes TEXT,
  UNIQUE(check_date, domain)
);

CREATE TABLE IF NOT EXISTS seen_domains (
  domain TEXT PRIMARY KEY,
  added_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stores_date ON stores(discovered_date);
CREATE INDEX IF NOT EXISTS idx_stores_country ON stores(brand_country);
CREATE INDEX IF NOT EXISTS idx_stores_category ON stores(category);
CREATE INDEX IF NOT EXISTS idx_stores_score ON stores(score);
CREATE INDEX IF NOT EXISTS idx_traffic_date ON weekly_traffic_checks(check_date);
CREATE INDEX IF NOT EXISTS idx_traffic_domain ON weekly_traffic_checks(domain);
