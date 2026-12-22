/**
 * ============================================================================
 * 🏷️ 共用型別定義
 * ============================================================================
 *
 * 分為四類：
 * 1. 外部 API 原始資料（玉山證券 V1..Vn 欄位、FindBillion、FinMind）
 * 2. 正規化後的資料模型（background 解析後傳給 content script）
 * 3. 本地股票資料庫（stock-data.json）
 * 4. UI 設定
 */

// ============================================================================
// 🌐 外部 API 原始資料
// ============================================================================

/** 玉山 API 的單列資料：欄位名稱為 V1、V2 ... Vn，值一律為字串 */
export type EsunRow = Partial<Record<`V${number}`, string>>;

/** 玉山 API 標準外層結構 */
export interface EsunResultSet {
    ResultSet?: {
        Result?: EsunRow[];
        ExpireTime?: string;
        Comment?: string;
    };
}

// ============================================================================
// 📦 正規化資料模型
// ============================================================================

/** 個股基本資料（Stock-Basic0001） */
export interface BasicInfo {
    /** 公司全名（V1） */
    fullName: string;
    /** 公司簡稱（V17） */
    shortName: string;
    /** 實收資本額，單位千元（V2）；股本（億元）= V2 / 100000 */
    capitalThousand: number | null;
    /** 發行股數，單位千股（V3）；市值 = 股價 × V3 × 1000 */
    sharesThousand: number | null;
    /** 每股面額（V4，元） */
    parValue: number | null;
    /** 市場別（V18：TSE / OTC …） */
    marketCode: string;
    /** 營收比重說明（V5） */
    revenueMix: string;
    /** 董事長（V6） */
    chairman: string;
    /** 總經理（V7） */
    president: string;
    /** 成立日期（V15） */
    foundedDate: string;
    /** 上市（櫃）日期（V16） */
    listedDate: string;
    /** 公司網站（V12），僅保留 http(s) */
    website: string;
}

/** 公司互動關係中的一家企業 */
export interface RelationItem {
    /** 去除交易所後綴的代號，例如 "1560" 或 "AAPL" */
    code: string;
    /** 公司名稱 */
    name: string;
    /** 交易所後綴（TW/TE/TT/US/JP...），沒有則為空字串 */
    exchange: string;
    /** 是否為台股（可連結至富果頁面） */
    isTaiwan: boolean;
}

/** 六種公司互動關係 */
export interface Relations {
    suppliers: RelationItem[];
    customers: RelationItem[];
    rivals: RelationItem[];
    alliances: RelationItem[];
    investOuts: RelationItem[];
    investIns: RelationItem[];
    /** 載入失敗的關係類型數量（0 表示全部成功） */
    failed: number;
}

/** 機構評等 */
export interface RatingItem {
    date: string;
    broker: string;
    rating: string;
    /** 目標價；無法解析時為 null */
    target: number | null;
    /** 前次評等 */
    previous: string;
}

/** 產能資料 */
export interface CapacityItem {
    location: string;
    spec: string;
    quantity: string;
    unit: string;
}

/** ETF 持股（FindBillion） */
export interface EtfHolding {
    symbol: string;
    name: string;
    /** 權重（%） */
    ratio: number;
    /** 持有股數 */
    shares: number;
}

/** 單一區間的主力買賣結果 */
export interface MajorPeriod {
    /** 區間天數（1/3/5/10/20） */
    days: number;
    /** 資料日期（YYYY/MM/DD） */
    date: string;
    /** 前 15 大買超分點的淨買超股數（≥ 0） */
    netBuy: number;
    /** 前 15 大賣超分點的淨賣超股數（≤ 0） */
    netSell: number;
    /** 區間成交股數（分母） */
    volume: number;
    /** 主力買賣超占成交量比率（%），正為買超 */
    ratio: number;
    /** 成交量來源：esun = 玉山 V7 欄位；finmind = FinMind 備援 */
    volumeSource: "esun" | "finmind";
}

/** 主力買賣：五個區間（缺資料者為 null） */
export interface MajorSummary {
    periods: Array<MajorPeriod | null>;
    /** 載入失敗的區間天數（用來區分「載入失敗」與「來源沒有資料」） */
    failedDays: number[];
}

/**
 * 法人連續買賣超（rank-chip0017-1 投信 / rank-chip0007-1 外資）
 *
 * 原始欄位：V10 = 目前連續天數（買為正、賣為負），V11 = 前一日的連續天數（同樣帶正負號），
 * V6 = 當日淨買賣張數，V9 = 當日淨買賣金額（千元）。
 * 📌 V11 與 V10 同號代表延續；異號才是「轉向」（例如 V10=1、V11=-5 → 由賣轉買，前連賣 5 天）。
 */
export interface ContinuousItem {
    date: string;
    direction: "buy" | "sell";
    /** 目前連續天數（絕對值） */
    days: number;
    /** 是否剛由反方向轉過來 */
    turned: boolean;
    /** 轉向前的反方向連續天數（turned 為 false 時為 0） */
    previousDays: number;
    /** 當日淨買賣張數（帶正負號） */
    lots: number;
    /** 當日淨買賣金額，千元（帶正負號） */
    amountThousand: number;
}

/** 帶資料日期的指標 */
export interface MetricValue {
    value: number | null;
    /** 資料日期（每日指標為交易日；季指標為季別日期，如 2026/06/01 = 2026Q2） */
    date: string | null;
}

/** 全市場清單中擷取出的個股快照 */
export interface MarketSnapshot {
    /** 每股淨值（季） */
    nav: MetricValue;
    /** 股價淨值比（日） */
    pb: MetricValue;
    /** 每股盈餘（單季） */
    eps: MetricValue;
    /** 本益比（日） */
    pe: MetricValue;
    /** 殖利率（日） */
    dividendYield: MetricValue;
    /** 毛利率（單季） */
    grossMargin: MetricValue;
    /** ROE（單季） */
    roe: MetricValue;
    /** ROA（單季） */
    roa: MetricValue;
    /** 投信連續買賣超（不在排行中則為 null） */
    trust: ContinuousItem | null;
    /** 外資連續買賣超 */
    foreign: ContinuousItem | null;
    /** 投信持股比（%） */
    trustHoldPct: number | null;
    /** 外資持股比（%） */
    foreignHoldPct: number | null;
    /** 持股比清單的資料日期（YYYY/MM/DD） */
    holdDate: string | null;
    /** 是否為 ETF / ETN / REITs（玉山代碼前綴 AP）；這類標的沒有法人連續買賣超排行 */
    isFund: boolean;
    /** 載入失敗的清單數量 */
    failed: number;
    /** 載入失敗的清單 id（用來區分「載入失敗」與「不在排行中」） */
    unavailable: string[];
}

// ============================================================================
// 📈 營收、股利、信用交易、估值（FinMind）
// ============================================================================

/** 單月營收（依營收月份遞增排序） */
export interface RevenueMonth {
    /** 營收所屬月份 "YYYY-MM"（不是公布月份） */
    month: string;
    /** 營收（元） */
    revenue: number;
    /** 月增率（%） */
    mom: number | null;
    /** 年增率（%） */
    yoy: number | null;
    /** 當年累計營收年增率（%）；缺任一月份時為 null */
    ytdYoy: number | null;
}

/** 一次股利分派（依除息 / 除權日新到舊；未公告日期者排最前） */
export interface DividendItem {
    /** 股利所屬期間，原始文字正規化後的顯示字串，例如 "2025"、"2026Q2" */
    period: string;
    /** 現金股利（元，盈餘 + 公積） */
    cash: number;
    /** 股票股利（元，盈餘 + 公積） */
    stock: number;
    /** 除息交易日 YYYY-MM-DD */
    exDate: string | null;
    /** 除權交易日 YYYY-MM-DD */
    exRightDate: string | null;
    /** 現金股利發放日 YYYY-MM-DD */
    payDate: string | null;
}

/** 單日融資融券（張；依日期遞增排序） */
export interface MarginDay {
    date: string;
    marginBalance: number;
    marginChange: number;
    /** 融資使用率（%）；無限額資料時為 null */
    marginUsage: number | null;
    shortBalance: number;
    shortChange: number;
    /** 券資比（%） = 融券餘額 / 融資餘額 */
    shortRatio: number | null;
}

/** 某項估值指標在歷史區間中的位置 */
export interface ValuationRange {
    current: number;
    min: number;
    median: number;
    max: number;
    /** 目前值的百分位（0～100） */
    percentile: number;
    /** 有效樣本數（交易日） */
    samples: number;
}

/** 近 5 年估值區間（虧損期等無效值已排除；無有效資料者為 null） */
export interface ValuationHistory {
    from: string;
    to: string;
    pe: ValuationRange | null;
    pb: ValuationRange | null;
    dividendYield: ValuationRange | null;
}

/** 單季財報（依季別遞增排序；金融業等沒有的科目為 null） */
export interface QuarterItem {
    /** 例如 "2026Q3" */
    quarter: string;
    /** 營收（元） */
    revenue: number | null;
    grossMargin: number | null;
    operatingMargin: number | null;
    eps: number | null;
}

// ============================================================================
// 🏛️ 選用功能（需使用者在設定頁授權）
// ============================================================================

/** 處置資訊 */
export interface DisposalInfo {
    /** YYYY-MM-DD */
    start: string;
    end: string;
    reason: string;
    measure: string;
}

/** 注意 / 處置狀態 */
export interface AlertSummary {
    /** 目前生效中或即將開始的處置 */
    disposal: DisposalInfo | null;
    /** 最近一個交易日被列為注意股票；date 為公告日 */
    attention: { date: string; reason: string } | null;
    /** 任一處置來源載入失敗：沒有查到處置時，必須另外標示「處置狀態無法確認」 */
    disposalFailed: boolean;
    /** 載入失敗的來源數；大於 0 且無結果時必須顯示「無法確認」，不可當成沒有 */
    failed: number;
}

/** 某一週的集保股權分散彙整 */
export interface HoldersWeek {
    /** YYYY-MM-DD */
    date: string;
    /** 股東人數 */
    holders: number;
    /** 千張以上大戶：人數與持股比（%） */
    over1000Count: number;
    over1000Pct: number;
    /** 400 張以上持股比（%，含千張以上） */
    over400Pct: number;
    /** 散戶（50 張以下）持股比（%） */
    retailPct: number;
}

/** 股權分散（依日期遞增；歷史由本機逐週累積） */
export interface HoldersSummary {
    weeks: HoldersWeek[];
}

/** 公司重大訊息 */
export interface Announcement {
    /** YYYY-MM-DD */
    date: string;
    /** HH:MM */
    time: string;
    subject: string;
    detail: string;
}

/** 多檔比較的一欄 */
export interface CompareItem {
    code: string;
    name: string;
    capital: number;
    market: MarketSnapshot;
}

/** 股票資料庫狀態 */
export interface StockDbStatus {
    /** 資料產生時間（ISO 字串）；舊版檔案沒有此欄位時為 null */
    generatedAt: string | null;
    /** 產業 / 概念 / 集團分類最近一次完整更新的時間；檔案沒有記錄時為 null */
    categoriesAt: string | null;
    /** 從 GitHub 下載的時間（epoch ms）；使用內建版本時為 null */
    fetchedAt: number | null;
    source: "bundled" | "remote";
    stocks: number;
    categories: number;
}

// ============================================================================
// 📚 本地股票資料庫（stock-data.json）
// ============================================================================

export type CategoryType = "概念" | "產業" | "集團";

export const CATEGORY_TYPES: readonly CategoryType[] = ["概念", "產業", "集團"];

export interface StockBasicInfoDb {
    股票代碼: string;
    股票名稱: string;
    股本_億元?: number;
    董事長?: string;
    總經理?: string;
    營收?: string;
    上市日期?: string;
    工廠?: string;
}

export interface StockCategoryDb {
    股票代碼: string;
    分類類型: CategoryType;
    分類名稱: string;
}

/** ETF / ETN / REITs（只供搜尋） */
export interface FundDb {
    代碼: string;
    名稱: string;
}

export interface StockDatabase {
    /** 資料產生時間（ISO 字串）；v2.2.0 起由更新腳本寫入 */
    generatedAt?: string;
    /** 產業 / 概念 / 集團分類最近一次完整更新的時間；每週更新只更新個股清單，不會改變這個時間 */
    categoriesAt?: string;
    /** v2.2.0 起提供；舊版會忽略此欄位 */
    funds?: FundDb[];
    basicInfo: StockBasicInfoDb[];
    categories: StockCategoryDb[];
}

/** 相關個股 */
export interface RelatedStock {
    code: string;
    name: string;
    /** 股本（億元），用於排序；ETF 等沒有股本者為 0（顯示時略過） */
    capital: number;
    /** 是否為 ETF / ETN / REITs */
    isFund?: boolean;
}

/** 某一分類與其成員（已排除目前個股） */
export interface RelatedCategory {
    type: CategoryType;
    name: string;
    /** 成員總數（不含目前個股） */
    total: number;
    /** 依股本排序的前 N 檔 */
    stocks: RelatedStock[];
}

export type RelatedGroups = Record<CategoryType, RelatedCategory[]>;

/** 搜尋結果 */
export interface SearchResults {
    stocks: RelatedStock[];
    categories: Array<{ type: CategoryType; name: string; count: number }>;
}

// ============================================================================
// 🎨 UI 設定
// ============================================================================

/** 資訊卡位置：right/left = 浮動固定；default = 嵌入頁面 */
export type CardPosition = "right" | "left" | "default";

/** 主題偏好：auto = 跟隨富果 */
export type ThemePreference = "auto" | "light" | "dark";

export type ResolvedTheme = "light" | "dark";

export interface UiSettings {
    position: CardPosition;
    visible: boolean;
    collapsed: boolean;
    /** 各區塊展開狀態（key = 區塊 id） */
    sections: Record<string, boolean>;
    theme: ThemePreference;
    /** 快速定位搜尋框的快捷鍵，例如 "Alt+Q" */
    shortcut: string;
    /** 工具列中要隱藏的外部連結 id */
    hiddenLinks: string[];
    /** 區塊顯示順序（區塊 id）；未列出的區塊依預設順序接在相鄰區塊之後 */
    sectionOrder: string[];
    /** 完全隱藏（也不載入資料）的區塊 id */
    hiddenSections: string[];
    /** 分頁恢復可見或跨日時，自動更新已過期的資料 */
    autoRefresh: boolean;
}
