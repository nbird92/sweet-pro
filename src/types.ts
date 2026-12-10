export interface CommodityConfig {
  rawPriceUsdCwt: number;
  oceanFreightUsdMt: number;
  yieldLossMultiplier: number;
  fxRate: number;
  refiningMarginCadMt: number;
  freightCostTotalCad: number;
  volumeMt: number;
  volumePerLoadMt: number;
  isDelivered: boolean;
  deliveredFreightCadMt: number;
  currency: 'USD' | 'CAD';
  isExport: boolean;
  /** Quote tool: price one or more specific products (each base + its differential). */
  isAddProduct?: boolean;
  exportDutyUsdMt: number;
  origin: 'Hamilton' | 'Vancouver';
  destination: string;
  freightType: 'Dry Van' | 'Bulk' | 'Liquid' | 'Bulk Rail' | 'Intermodal' | 'Transload' | '';
  useManualFreight: boolean;
  contractStartDate?: string;
  contractEndDate?: string;
  isPalletCharge: boolean;
  palletCostCadMt: number;
  palletType?: 'CHEP' | 'One Way' | '';
  /** Free-form: options come from the Shipping Terms table (ShippingTerm.name). */
  shippingTerms?: string;
  paymentTerms?: string; // Payment terms (e.g. "Net 30", "2% / Net 15")
  customerDifferentialCadMt: number; // Customer-specific differential (CAD/MT)
  sugarLossPct?: number; // Sugar loss % — final price is multiplied by (1 + pct/100)
  /** Quote tool: price the same quote over several periods (3, 6, 12 months …). */
  isMultiTimeframe?: boolean;
  /** The periods after the first; Timeframe 1 is contractStartDate..contractEndDate. */
  extraTimeframes?: QuoteTimeframe[];
}

/** One extra Customer Quote period ("Mon YYYY" market months). Every other input
 *  is shared; raws and FX are averaged over this period's months. */
export interface QuoteTimeframe {
  id: string;
  startDate: string;
  endDate: string;
}

export interface SKU {
  id: string;
  productCode?: string; // Uniform 6-digit catalog code (e.g. "000001"). Display value for the Prod No. column.
  name: string; // Product Description (editable)
  productGroup: string;
  category: 'Conventional' | 'Organic';
  netWeight: number;
  brix: number;
  premiumCadMt: number; // Default Differential
  netWeightKg?: number;
  grossWeightKg?: number;
  maxColor: number;
  location: string;
  description?: string;
  sugarType?: string; // e.g., Granulated, Liquid, Icing, Brown, Yellow, Molasses
  productFormat?: string; // Format field (e.g., Bulk, Bagged, Tote, Liquid)
  shortForm?: string; // Auto-calculated: ProductGroupCode + C/B + SugarTypeAbbr
  productLongForm?: string; // Auto-calculated: ProductFormat + SugarType + Conv./Organic + Color
  // Logistics fields — edited on the Products page (moved from the QA card).
  // Readers fall back to the legacy QA product values when blank.
  warehouse?: string;          // Liquid | DRY (feeds Stock Requests)
  commodityGroup?: string;     // WHT | LIQ SUCROS (feeds Stock Requests)
  terminal?: string;           // Terminal code (from the product location's terminals)
  terminalName?: string;       // Terminal name
}

export interface ShipToLocation {
  id: string;
  locationCode: string;
  name: string;
  addressLine1: string;
  addressLine2?: string;
  city?: string;
  province?: string;     // Province / State
  country?: string;
  postalCode?: string;
  phone?: string;
  email?: string;                  // legacy generic contact email (kept for back-compat)
  coaEmail?: string;               // where this location's Certificate of Analysis is sent
  orderConfirmationEmail?: string; // where this location's Order Confirmation is sent (falls back to customerServiceEmail)
  customerServiceEmail?: string;   // where this location's BOL / Return Order Confirmation are sent (and OC when no orderConfirmationEmail)
  logisticsEmail?: string;         // CC'd on this location's shipping documents (Order Confirmation / BOL / Return Order)
  /** Which documents are emailed AUTOMATICALLY for orders shipping to this
   *  location (Email Center's master "enabled" switch still applies). */
  autoSend?: {
    orderConfirmation?: boolean;   // when the order is Confirmed
    bol?: boolean;                 // on Complete & Bill
    coa?: boolean;                 // on Complete & Bill
    returnConfirmation?: boolean;  // when a return order is completed
  };
  notes?: string;
  /** Per-SHIP-TO email-import rules — when a scanned PO matches this delivery
   *  site, these beat the customer-level importRules (a site that always takes
   *  one product from one origin is even more specific than the customer). */
  importRules?: ShipToImportRules;
}

export interface ShipToImportRules {
  defaultProducts?: Array<{
    sugarForm: '' | 'liquid' | 'brown' | 'yellow' | 'granulated' | 'icing' | 'molasses';
    productValue: string;
    productKey: string;
  }>;
  defaultOrigin?: string; // canonical Location.name (shipping origin for this site)
  updatedAt?: string;
}

export interface Customer {
  id: string;
  name: string;
  customerNumber?: string;
  defaultLocation: string;  // canonical Location.name — see locations table
  address?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  defaultMargin: number;
  contactEmail?: string;
  contactPhone?: string;
  qaContractEmail?: string;
  salesContactEmail?: string;
  customerServiceEmail?: string;
  notes?: string;
  salespersonId?: string;
  csrId?: string;               // Customer service rep (Person.id, department 'customer service')
  defaultCarrierCode?: string;
  chepAccountNumber?: string;   // customer's CHEP pallet account number
  defaultCurrency?: string;     // 'CAD' | 'USD' — fallback currency when no contract currency is known
  defaultPaymentTerms?: string; // Payment terms (e.g. "Net 30", "2% / Net 15")
  creditLimit?: number;         // Internal credit limit, in the customer's default currency
  insuredCreditLimit?: number;  // Insured credit limit (credit insurance), in the customer's default currency
  itasCustomerName?: string;
  /** Extra ITAS accounts this customer trades under (itasCustomerName is the
   *  primary). Read every name through itasNamesOf() in utils/customerItas. */
  itasCustomerNames?: string[];
  corporateName?: string;      // legal / corporate entity name (e.g. for invoices and contracts)
  customerGroupId?: string;
  shipToLocations?: ShipToLocation[];
  /** Quotes saved from the Customer Quote page (Save Quote). */
  savedQuotes?: SavedQuote[];
  /** Explicit, operator-edited defaults the email PO importer applies for this
   *  customer — most customers order the same product to the same location on
   *  nearly every PO, so a stored rule beats fuzzy text matching. */
  importRules?: CustomerImportRules;
}

/** Per-customer email-import rules. `defaultProducts` is keyed by the sugar
 *  form DETECTED in the PO line's description ('' = any / no form detected)
 *  because liquid-vs-granulated is the one recurring ambiguity; a customer that
 *  only ever orders one product gets a single '' entry. */
export interface SavedQuote {
  id: string;
  savedAt: string;        // ISO timestamp
  savedBy?: string;
  product: string;
  /** The quote's Bulk Product (QA/SKU id) — restored when booking from the quote. */
  bulkProductKey?: string;
  origin: string;
  destination?: string;
  shippingTerms?: string;
  isDelivered?: boolean;
  volumeMt: number;
  currency: string;
  finalPriceMt: number;
  totalValue: number;
  rawPriceUsdCwt?: number;
  fxRate?: number;
  marginCadMt?: number;
  paymentTerms?: string;
  startDate?: string;
  endDate?: string;
  // ── Full price build-up (every contract element) ──
  rawPriceUsdMt?: number;
  oceanFreightUsdMt?: number;
  yieldLossMultiplier?: number;
  sugarLossPct?: number;
  /** Total cost of raws, in the quote currency (/MT). */
  totalCostOfRaws?: number;
  /** FCA bulk price at the origin, in the quote currency (/MT). */
  fcaBulkMt?: number;
  supplyChainCostMt?: number;
  deliveredFreight?: number;
  freightType?: string;
  volumePerLoadMt?: number;
  exportDuty?: number;
  palletCharge?: number;
  palletType?: string;
  perUnitPrice?: number;
  /** Per-product prices: base + each product's differential. */
  productLines?: Array<{ product: string; productKey?: string; productName?: string; differentialCadMt: number; finalPriceMt: number; perUnit?: number }>;
  /** Customer Quote inputs at save time — everything except the live #11 raw
   *  price and FX. Book Contract restores the quote page from these. */
  inputs?: {
    config: Partial<CommodityConfig>;
    products?: Array<{ key: string; value: string; label: string; differentialCadMt: number }>;
  };
}

export interface CustomerImportRules {
  defaultProducts?: Array<{
    sugarForm: '' | 'liquid' | 'brown' | 'yellow' | 'granulated' | 'icing' | 'molasses';
    productValue: string;  // catalog product value (same string POReviewLine.productValue stores)
    productKey: string;    // option key (qa.id / sku.id)
  }>;
  defaultOrigin?: string;    // canonical Location.name (shipping origin)
  defaultShipToId?: string;  // ShipToLocation.id on this customer
  /** false/undefined: rules fill blanks and break low-confidence ties.
   *  true: rules override fuzzy matches (never explicit contract origins or
   *  exact ship-to address matches). */
  alwaysApply?: boolean;
  notes?: string;
  updatedAt?: string;
}

/** The departments the Departments table starts with (seeded once, on an empty
 *  table). Apart from the REQUIRED ones they can be renamed or deleted. */
export const BUILTIN_DEPARTMENTS = ['sales', 'operations', 'logistics', 'customer service', 'QA', 'trading'] as const;
export type BuiltinDepartment = typeof BUILTIN_DEPARTMENTS[number];
/** Departments app features depend on (sales → live market data, QA → QA reps,
 *  customer service → CSRs): always available, names fixed, never deleted. */
export const REQUIRED_DEPARTMENTS = ['sales', 'QA', 'customer service'] as const;

/** A row of the People page's Departments table (collection `departments`).
 *  `name` is the value stored on Person.department. */
export interface Department {
  id: string;
  name: string;
  description?: string;
  teamEmail?: string;   // the department's shared inbox, e.g. the valuation team
  managerId?: string;   // Person.id
}

export interface Person {
  id: string;
  name: string;
  email: string;
  phone?: string;
  /** A Departments-table name (one of the built-ins or a custom department). */
  department: BuiltinDepartment | (string & {});
  salespersonNumber?: string;
  position?: string;        // job title, e.g. "Logistics Coordinator"
  /** Location.name — the user's home site: default Shipment Schedule location
   *  and Customer Quote origin when this person is signed in. */
  defaultLocation?: string;
  /** Permission group — will gate which pages the user can open. */
  permission?: PermissionGroup | '';   // '' = none (Firestore rejects undefined fields)
  notes?: string;
}

/** Permission groups a Person can belong to. Page access per group is not
 *  enforced yet; this is the assignment the access rules will read. */
export const PERMISSION_GROUPS = ['Admin', 'Manager', 'Sales', 'Operations', 'Logistics', 'Customer Service', 'QA', 'Finance', 'Read Only'] as const;
export type PermissionGroup = typeof PERMISSION_GROUPS[number];

export interface ProductGroup {
  id: string;
  name: string;
  color: string;
  bolCode: string;
  warehouse?: string;   // Liquid | DRY
  commodity?: string;   // WHT | LIQ SUCROS
}

export const INITIAL_PRODUCT_GROUPS: ProductGroup[] = [
  { id: 'PG-001', name: 'Bulk', color: '#E4E3E0', bolCode: 'B' },
  { id: 'PG-002', name: 'Bagged', color: '#F5F5F5', bolCode: 'P' },
  { id: 'PG-003', name: 'Tote', color: '#F9F9F9', bolCode: 'T' },
  { id: 'PG-004', name: 'Liquid', color: '#FFFFFF', bolCode: 'L' },
];

export const INITIAL_SKUS: SKU[] = [
  { id: 'PROD-001', name: 'Bulk Fine Granulated 45', productGroup: 'Bulk', category: 'Conventional', netWeight: 1000, brix: 99.9, premiumCadMt: 0, netWeightKg: 1000, maxColor: 45, location: 'Hamilton', description: 'Standard bulk sugar' },
  { id: 'PROD-002', name: '20kg Fine Granulated Bag 45', productGroup: 'Bagged', category: 'Conventional', netWeight: 20, brix: 99.9, premiumCadMt: 130, netWeightKg: 20, maxColor: 45, location: 'Hamilton', description: '20kg industrial bags' },
  { id: 'PROD-003', name: '1,000kg Fine Granulated Totes 45', productGroup: 'Tote', category: 'Conventional', netWeight: 1000, brix: 99.9, premiumCadMt: 75, netWeightKg: 1000, maxColor: 45, location: 'Hamilton', description: 'Large industrial totes' },
];

export const INITIAL_CUSTOMERS: Customer[] = [
  { id: 'CUST-001', name: "Alberta Honey Co Op", defaultLocation: "Hamilton", defaultMargin: 250 },
  { id: 'CUST-002', name: "Cavalier Candies", defaultLocation: "Hamilton", defaultMargin: 250 },
  { id: 'CUST-003', name: "Pacific Blends", defaultLocation: "Vancouver", defaultMargin: 250 },
  { id: 'CUST-004', name: "Sunco Foods", defaultLocation: "Vancouver", defaultMargin: 250 },
  { id: 'CUST-005', name: "Favorite Foods", defaultLocation: "Vancouver", defaultMargin: 250 },
  { id: 'CUST-006', name: "Save On Foods", defaultLocation: "Vancouver", defaultMargin: 250 },
  { id: 'CUST-007', name: "Punjab Milk Foods", defaultLocation: "Vancouver", defaultMargin: 250 },
  { id: 'CUST-008', name: "Costco", defaultLocation: "Vancouver", defaultMargin: 250 },
  { id: 'CUST-009', name: "Royal Ridge", defaultLocation: "Vancouver", defaultMargin: 250 },
  { id: 'CUST-010', name: "FCF Brands", defaultLocation: "Hamilton", defaultMargin: 250 },
  { id: 'CUST-011', name: "BCC", defaultLocation: "Vancouver", defaultMargin: 250 }
];

export interface SupplyChainComponent {
  id: string;
  component: string;
  provider: string;
  totalCostCad: number;
  weightPerLoadMt: number;
  baseRate?: number;         // base rate; Total Cost = baseRate × (1 + fuelSurchargePct/100)
  fuelSurchargePct?: number; // fuel surcharge percentage applied to the base rate
  currency?: string;         // 'CAD' | 'USD' — currency the rate is quoted in
}

export interface FreightRate {
  id: string;
  origin: string;
  destination: string;
  provider: string;
  cost: number;
  freightType: 'Dry Van' | 'Bulk' | 'Liquid' | 'Bulk Rail' | 'Intermodal' | 'Transload';
  /** True when this rate covers an INTERNAL transfer between Sucro locations
   *  (destination is a QA location) rather than a customer destination. */
  internalTransfer?: boolean;
  mtPerLoad: number;
  startDate?: string;
  endDate?: string;
}

export interface FuelSurcharge {
  id: string;
  carrierCode: string;
  carrier: string;
  surchargePercent: number;
  startDate: string;
  endDate: string;
}

export const INITIAL_FUEL_SURCHARGES: FuelSurcharge[] = [];

/** A tolling (refining) fee per metric tonne, set per product group + location. */
export interface TollingFee {
  id: string;
  productGroup: string;   // Product Group name (from the Product Groups table)
  location: string;       // Location name (from the Locations table)
  amountPerMt: number;    // Tolling fee amount per MT
  currency: string;       // e.g. "CAD", "USD"
  taxRate?: number;       // Tax rate as a percentage (e.g. 13 for 13%); Tax = Net Amount × taxRate/100
  /** When true, this fee's tolled volume comes from COMPLETED TRANSFERS (matched
   *  by product group + location) instead of invoices. */
  internalTransfer?: boolean;
  startDate?: string;     // ISO yyyy-mm-dd — fee effective from
  endDate?: string;       // ISO yyyy-mm-dd — fee effective to
}

export const INITIAL_TOLLING_FEES: TollingFee[] = [];

/** One custom charge on a contract (CAD/MT, added to the price per MT). */
export interface CustomCharge {
  id: string;
  /** What it's for, e.g. "BonSucro". */
  label: string;
  amountCadMt: number;
}

export interface Contract {
  id: string;
  contractNumber: string;
  customerNumber: string;
  customerName: string;
  contractVolume: number;
  volumeTaken: number;
  volumeOutstanding: number;
  startDate: string;
  endDate: string;
  skuName: string;
  /** The contract's base (bulk) product — a Bulk Granulated or Molasses catalog
   *  product picked on the Customer Quote (display name) and its QA/SKU id. The
   *  contract's finalPrice is this product's price; other products are priced
   *  off it with their differentials. */
  bulkProduct?: string;
  bulkProductKey?: string;
  origin: string;
  destination: string;
  finalPrice: number;
  currency: string;
  notes?: string;
  shippingTerms?: string;
  fxRate?: number;
  rawPriceUsdMt?: number;
  /** The raws exactly as entered (USD/cwt). rawPriceUsdMt (= this × 22.0462) is
   *  what prices the contract; this is what's shown, so a small raw (e.g.
   *  1.3861) is never read back as a per-cwt value of its own USD/MT figure. */
  rawPriceUsdCwt?: number;
  /** Ocean freight on the raw sugar (USD/MT) — from the Customer Quote at booking. */
  oceanFreightUsdMt?: number;
  deliveredFreight?: number;
  exportDuty?: number;
  palletCharge?: number;
  paymentTerms?: string; // Payment terms (e.g. "Net 30", "2% / Net 15")
  palletType?: 'CHEP' | 'One Way' | '';
  /** Custom charges added to the price per MT, each entered in CAD/MT with
   *  what it's for (e.g. BonSucro) — ÷ FX on a USD contract. Read through
   *  contractCustomCharges (it also reads the single charge below). */
  customCharges?: CustomCharge[];
  /** VIEW-ONLY, never saved: set by withAutoAgreements on a contract that joins
   *  an agreement automatically (its customer is in the agreement's customer
   *  group) rather than through its own agreement number. */
  agreementAuto?: boolean;
  /** @deprecated the single custom charge saved before customCharges. */
  customChargeCadMt?: number;
  /** @deprecated its description. */
  customChargeLabel?: string;
  margin?: number; // Margin in CAD/MT
  /** Delivered contract (the Customer Quote's Delivered toggle). Unset on older
   *  contracts: derived from delivered freight / delivered shipping terms. */
  delivered?: boolean;
  /** Yield loss multiplier on raws + ocean freight (Customer Quote default 1.08). */
  yieldLossMultiplier?: number;
  /** Sugar loss % — applied to the refined bulk cost. */
  sugarLossPct?: number;
  /** Supply chain cost per MT (contract currency) — Vancouver origin. */
  supplyChainCostMt?: number;
  /** Bulk base price per MT (contract currency), calculated from the pricing
   *  fields: before delivered freight, duty, pallets and payment-term uplift. */
  bulkBasePrice?: number;
  active?: boolean; // Contract active status (defaults to true)
  /** Additional customer IDs allowed to draw on this contract beyond the primary
   *  customer / its group — e.g. Ventura authorized to use Nestle's contracts. */
  allowedCustomerIds?: string[];
  contractLines?: ContractLine[]; // Product-specific lines with differentials
  contractDate?: string; // ISO date the contract was signed/created (display + CSV)
  itasName?: string; // ITAS-system customer name, mirrored onto the contract for CSV portability
  /** Contract numbers merged into this one (Merge tool). Their invoices and
   *  orders count toward this contract's volume taken / on order. */
  mergedFrom?: string[];
  /** The agreement this contract is booked under (Agreements page) — its id,
   *  and its number mirrored for display / change notes. */
  agreementId?: string;
  agreementNumber?: string;
}

/** A product on an agreement, with the differential (CAD/MT) every contract
 *  booked under the agreement gets for it. */
export interface AgreementProduct {
  id: string;
  /** QA / SKU id of the exact catalog product. */
  productKey: string;
  /** The catalog value order lines carry (what contract lines match on). */
  productName: string;
  /** Full catalog product name for display. */
  productDisplayName?: string;
  differentialCadMt: number;
}

/** An over-arching agreement with a customer that contracts are booked under.
 *  It fixes the margin, ocean freight and product differentials; contracts
 *  booked under it may total no more than Max Volume (Original Volume when no
 *  Max is set). */
export interface Agreement {
  id: string;
  agreementNumber: string;
  /** The customer group the agreement is with (Customer Groups). Every customer
   *  in the group can book contracts under it, and all of them count. */
  customerGroupId?: string;
  /** Its name, mirrored for display. */
  customerGroupName?: string;
  /** Main customer — one of the group's customers. The Sales Agreement takes
   *  its corporate name, address, customer number and contacts. */
  mainCustomerId?: string;
  /** Agreements saved before they were with a customer group: the one customer
   *  (its group is used — agreementGroupId). '' once a group is picked. */
  customerId: string;
  customerName: string;
  startDate: string;
  endDate: string;
  marginCadMt: number;
  oceanFreightUsdMt: number;
  /** Yield / Loss multiplier on the raws (default 1.08 — see agreementYieldLoss). */
  yieldLoss?: number;
  /** Origin: an active location's name (Locations table) — the quote's Origin. */
  origin?: string;
  /** Shipping terms, from the Shipping Terms table (Supply Chain page). */
  shippingTerms?: string;
  /** Payment terms (PAYMENT_TERMS_OPTIONS, e.g. "Net 30", "2% / Net 15"). */
  paymentTerms?: string;
  originalVolume: number;
  minVolume?: number;
  maxVolume?: number;
  products?: AgreementProduct[];
  /** Custom charges (CAD/MT, e.g. BonSucro) — the same as a contract's. Picking
   *  the agreement adds them to the contract (Edit Contract) or to the quote's
   *  price (Customer Quote → the booked contract carries them). */
  customCharges?: CustomCharge[];
  notes?: string;
  /** Active box on the agreement menu (defaults to true). Inactive agreements
   *  aren't offered on the Customer Quote (or Edit Contract) and take no
   *  contracts automatically; contracts booked under one keep it. */
  active?: boolean;
  createdAt?: string;
  createdBy?: string;
}

export interface ContractLine {
  id: string;
  productName: string;
  differentialCadMt: number; // Product-specific differential (CAD/MT)
  finalPriceMt: number; // Bulk price + differential = line-specific final price
  /** Full catalog product name (naming formula) for display — productName stays
   *  the catalog value order lines carry, which is what lines are matched on. */
  productDisplayName?: string;
  /** QA / SKU id of the exact catalog product. */
  productKey?: string;
}

export interface Shipment {
  id: string;
  week: string;
  date: string;
  day: string;
  time: string;
  bay: string;
  customer: string;
  product: string;
  contractNumber?: string;
  po: string;
  bol: string;
  qty: number;
  carrier: string;
  arrive: string;
  start: string;
  out: string;
  status: string;
  notes?: string;
  color?: string;
  scaledQty?: number;
  /** Truck weights off the scale ticket (entered / imported as-is). */
  tareWeight?: number;
  grossWeight?: number;
  trailerNo?: string;
  colour?: string;
  lotNumber?: string;
  lotNumbers?: string[];
  deliveryDate?: string;
  sealNumbers?: string[];
  originOfGoods?: string;
  location?: string;
}

/** A terminal code paired with its display name, scoped to a warehouse type.
 *  A Location can have many — one per warehouse (e.g. a Liquid terminal and a DRY
 *  terminal). A Stock Request row picks the terminal whose `warehouse` matches the
 *  ordered product's QAProduct.warehouse. */
export interface TerminalName {
  terminal: string;      // terminal code / short id
  terminalName: string;  // full terminal name
  warehouse?: string;    // 'Liquid' | 'DRY' — matches QAProduct.warehouse
}

export interface Location {
  id: string;
  locationCode: string;
  name: string;
  /** Legal shipper name printed on the BOL (Shipper) and Packing List (Ship From).
   *  Falls back to `name` when empty. */
  bolName?: string;
  /** Port of origin printed on the Sales Contract (e.g. "Hamilton, ON"). Also
   *  shown as the Origin of contracts that aren't delivered. */
  portOfOrigin?: string;
  /** Local time zone (IANA, e.g. America/Vancouver). Shipment appointment times
   *  at this location are in this zone. Unset: Vancouver sites Pacific, else Eastern. */
  timeZone?: string;
  address: string;
  city: string;
  province: string;
  postalCode: string;
  bays: string[];
  /** Optional bay → product groups mapping (bay name → ProductGroup.name list,
   *  e.g. "Liquid Bay" → ["Liquid"], "Dry Bulk" → ["Bulk", "Bagged"]). Drives
   *  the scan-PO menu's bay auto-suggestion: a load's product group picks the
   *  bay assigned to handle it. (Legacy single-string values still accepted.) */
  bayProductGroups?: Record<string, string[] | string>;
  /** Terminals served from this location — each a { terminal, terminalName } pair. */
  terminalNames?: TerminalName[];
  active?: boolean; // Whether this location is shown in the location dropdowns across the app. Defaults to true when undefined.
  appointmentStartTime?: string;  // e.g. '00:00'
  appointmentEndTime?: string;    // e.g. '22:30'
  appointmentDuration?: number;   // minutes per appointment slot (e.g. 90)
  // GFSI Audit
  gfsiAuditStartDate?: string;
  gfsiAuditEndDate?: string;
  gfsiAuditCertifier?: string;
  gfsiAuditReport?: QADocument;
  gfsiAuditCertificate?: QADocument;
  // Organic Audit
  organicAuditStartDate?: string;
  organicAuditEndDate?: string;
  organicAuditCertifier?: string;
  organicAuditReport?: QADocument;
  organicAuditCertificate?: QADocument;
  /** Person.id (department 'QA') — this location's QA manager. */
  qaManagerId?: string;
  // Kosher certification
  kosherCertStartDate?: string;
  kosherCertEndDate?: string;
  kosherCertifier?: string;
  kosherCertificate?: QADocument;
  // Halal certification
  halalCertStartDate?: string;
  halalCertEndDate?: string;
  halalCertifier?: string;
  halalCertificate?: QADocument;
}

export const INITIAL_LOCATIONS: Location[] = [
  {
    id: 'LOC-001',
    locationCode: '100',
    name: 'Hamilton',
    address: '123 Ferguson Ave.',
    city: 'Hamilton',
    province: 'ON',
    postalCode: 'L8L 1L1',
    bays: ['BAY 1 (W) - FERGUSON AVE.', 'BAY 2 (E) - FERGUSON AVE.'],
    appointmentStartTime: '00:00',
    appointmentEndTime: '22:30',
    appointmentDuration: 90
  },
  {
    id: 'LOC-002',
    locationCode: '200',
    name: 'Vancouver',
    address: '456 Port Road',
    city: 'Vancouver',
    province: 'BC',
    postalCode: 'V6B 1A1',
    bays: ['BAY 1', 'BAY 2'],
    appointmentStartTime: '06:00',
    appointmentEndTime: '18:00',
    appointmentDuration: 30
  }
];

export interface Carrier {
  id: string;
  carrierNumber: string;
  name: string;
  contactEmail?: string;      // primary email (kept for PDFs / legacy; = contactEmails[0])
  contactEmails?: string[];   // all of the carrier's email addresses
  contactPhone?: string;
  notes?: string;
  defaultLocationCode?: string;
  /** Named charges this carrier bills (e.g. "Detention" $100 per hour,
   *  "Cancellation" $350 flat). A "Per hour" demurrage/detention charge prices
   *  demurrage slips that only list the billable hours. */
  charges?: CarrierCharge[];
}

export interface CarrierCharge {
  id: string;
  name: string;
  amount: number;
  basis?: 'Flat' | 'Per hour';
}

export interface TransferLeg {
  id: string;
  legNumber: number;
  from: string;
  to: string;
  carrier: string;
  carrierBol?: string;  // the carrier's own BOL number for this transload
  amount: number; // MT for this leg
  shipmentDate?: string;
  arrivalDate?: string; // delivery date
  status?: string;
  notes?: string;
}

export interface Transfer {
  id: string;
  transferNumber: string;
  from: string;
  to: string;
  shipmentDate: string;
  arrivalDate: string;
  carrier: string;
  product: string;
  amount: number;
  po?: string;
  lotCode?: string;
  notes?: string;
  status: string;
  legs?: TransferLeg[];
  customer?: string;
  brix?: string;
  papsNo?: string;
  trailerNo?: string;
  customsEntryNo?: string;
  contractNumber?: string;
  splitNumber?: string;
  portOfEntry?: string;
  htsCode?: string;
  silo?: string;
  countryOfOrigin?: string;
  /** Per-product line items (same shape as order lines) — when present, the
   *  transfer's product/amount are derived from these. */
  lineItems?: OrderLineItem[];
}

export interface Invoice {
  id: string;
  invoiceNumber?: string;
  bolNumber: string;
  /** The BOL the import sheet records for this invoice, set when the app gave the
   *  invoice a unique BOL (bolNumber = "<sheet BOL>-2", "-3", …) because another
   *  invoice already holds the sheet's. Syncs match on this one, so the unique
   *  BOL is never reverted and links behave as before. See utils/invoiceBol.ts. */
  sourceBolNumber?: string;
  /** The OTHER invoice numbers folded into this one: a single load billed on
   *  several contracts (same BOL + PO) was merged into one invoice with a line
   *  per contract. Each line's sourceInvoiceNumber says which number it was.
   *  Syncs match these numbers to this invoice. See utils/invoiceBol.ts. */
  mergedInvoiceNumbers?: string[];
  customer: string;
  product: string;
  po: string;
  qty: number;
  carrier: string;
  amount: number;
  pricePerMt?: number; // Price per metric ton — amount = pricePerMt × qty
  shipmentId: string;
  date: string;
  status: string;
  splitNo?: string;
  dueDate?: string; // Calculated from date + customer payment terms
  deliveryDate?: string; // Delivery date carried from the matching order; propagated into the shipment
  shipmentDate?: string; // Shipment (pick-up) date — from the matching order, else its shipment-schedule row
  trailerNo?: string;    // Trailer number(s) from the sync sheet; propagated into the shipment Trailer No. field
  lineItems?: OrderLineItem[]; // Line item details from the linked order
  shippingTerms?: string;
  location?: string;
  contractNumber?: string;
  papsNo?: string;          // PAPS number (cross-border customs pre-arrival)
  excludeFromTolling?: boolean; // unticked "Tolling Fees" box — omit from tolling fee calculations/reports
  customsEntryNo?: string;  // Customs entry number
  reversals?: string;       // Reversal/credit reference or amount, from the sync sheet
  lotCode?: string;         // Lot code(s) from the matching shipment (by BOL), captured at Complete & Bill
  currency?: string;        // 'CAD' | 'USD' — blank = contract / order / customer default
}

/** One line of a receipt: an invoice it pays (Invoices column), else a fee /
 *  interest / "On account" line, with its IN CAD and Amount applied cells. */
export interface ReceivableLine {
  /** Invoices cell as written (SI2516042, CI2501713, "Bank Fees / Price Difference", …). */
  ref: string;
  /** IN CAD cell as written (an amount, or a note such as "On account" / a reference). */
  inCad?: string;
  /** Amount applied to this line, in the receipt currency. */
  amountApplied?: number;
}

/** A payment received (Accounts Receivable page), imported from the "Receipt of
 *  Funds" workbooks: one block of rows per payment. Keyed by its CI number, so a
 *  re-import updates rather than duplicates. */
export interface AccountReceivable {
  id: string;
  company: string;
  currency: string;
  totalReceived: number;
  totalApplied: number;
  /** The figure under Total Amount Applied on the receipt's second row (the
   *  difference between received and applied), when not zero. */
  unapplied?: number;
  lines: ReceivableLine[];
  /** First Customer & Notes line (the customer as the bank shows it). */
  customer: string;
  /** Further Customer & Notes lines ("Funds received in M & T - 6223", "NO REF"). */
  notes?: string[];
  /** ISO date (Date column). */
  date: string;
  /** CI cell as written ("VM - CI2504904"). */
  ci: string;
  /** Further CI-column lines ("Match - CI2500892"). */
  ciNotes?: string[];
  /** The tab's batch number (2753). */
  batch?: string;
  sourceSheetId?: string;
  sourceTab?: string;
  importedAt?: string;
  importedBy?: string;
  updatedAt?: string;
}

// A demurrage / wait-time / accessorial invoice issued BY a freight carrier TO Sucro
// (e.g. Tandet, Denali) for detention, layover, cancellation or delay charges on a
// shipment — NOT a sugar purchase order. Matched to the underlying order/customer by
// the customer PO number or the Sucro BOL number printed on the carrier's invoice.
export interface DemurrageInvoice {
  id: string;
  carrier: string;          // The logistics provider that issued the invoice (Tandet, Denali, …)
  invoiceNumber: string;    // The carrier's invoice number (e.g. 532476B)
  po: string;               // Customer PO referenced on the invoice
  bolNumber: string;        // Sucro BOL referenced on the invoice
  customer?: string;        // Resolved from the order/invoice matching the PO or BOL
  shipmentDate?: string;    // The "Shipped" date on the invoice (ISO)
  amount: number;           // Total due (incl. tax) in the invoice currency
  netAmount?: number;       // Net (pre-tax) amount
  hours?: number;           // Billable demurrage / detention hours
  hourlyRate?: number;      // Hourly rate printed on the invoice, when stated
  amountBasis?: string;     // Set when the amount was CALCULATED from hours × rate (e.g. "2.5 h × $100.00/h (Detention)")
  cleanupV?: number;        // Demurrage clean-up version applied (src/utils/demurrage.ts) — stored rows are cleaned once
  currency?: string;        // CAD / USD
  description?: string;     // Charge description (Demurrage, Layover, Cancellation, …)
  location?: string;        // Origin location (from the shipper), e.g. Hamilton
  status?: string;          // Operator workflow status (New / Approved / Disputed / Paid)
  invoiceDate?: string;     // The invoice date (ISO)
  notes?: string;
  sourceEmailId?: string;   // Gmail message id it was imported from
  sourceFile?: string;      // Attachment filename
  createdAt?: string;
}

export interface OrderLineItem {
  id: string;
  productName: string;
  productDisplayName?: string; // Rendered Product Name captured at selection time so the line shows what the user picked even when several QA products share a SKU name
  productKey?: string; // QA product id (or SKU id for unpaired SKUs) — uniquely identifies the chosen catalog variant so display logic can render the correct shortform when multiple QAs share an SKU name
  qty: number;
  contractNumber: string;
  netWeightPerUnit: number;
  totalWeight: number;
  unitAmount?: number;
  mtAmount?: number;
  lineAmount?: number;
  /** Merged invoices only: this line's split number and the invoice number it
   *  was billed under before the merge (the sync updates its qty by that number). */
  splitNo?: string;
  sourceInvoiceNumber?: string;
}

export interface Order {
  id: string;
  bolNumber: string;
  customer: string;
  product: string;
  contractNumber?: string;
  po: string;
  date: string;
  shipmentDate?: string;
  pickupTime?: string;     // requested pick-up/load time (HH:MM) — pre-fills the appointment
  deliveryDate?: string;
  status: 'Open' | 'Confirmed' | 'Cancelled' | 'Completed';
  lineItems: OrderLineItem[];
  amount: number;
  carrier?: string;
  /** Free-form: options come from the Shipping Terms table (ShippingTerm.name). */
  shippingTerms?: string;
  location?: string;       // shipping origin from contract
  splitNumber?: string;    // user-entered split number
  currency?: string;       // currency from CSV or contract (e.g. "CAD", "USD")
  palletType?: 'CHEP' | 'One Way' | ''; // from contract
  hidden?: boolean;        // hide instead of delete for confirmed orders (BOL permanently reserved)
  shipToLocationId?: string; // references ShipToLocation.id under the order's customer
  papsNo?: string;          // PAPS number (cross-border customs pre-arrival)
  excludeFromTolling?: boolean; // unticked "Tolling Fees" box — omit from tolling fee calculations/reports
  customsEntryNo?: string;  // Customs entry number
  lotCode?: string;         // Lot code(s) — e.g. mapped from an order-sheet-sync column
  /** Scaled (weighed) quantity in MT — mirrored with the linked shipment's Scaled Qty (by BOL). */
  scaledQtyMt?: number;
}

/** One row in the Email Center's PO-import dashboard. Written by the app each
 *  time it ingests an emailed PO (from the Gmail inbox scan queue) into an order. */
export interface PoImportLogEntry {
  id: string;
  importedAt: string;          // ISO — when the app turned the queued PO into an order
  receivedAt?: string;         // ISO — when the email arrived (from the cron)
  fromEmail?: string;          // sender of the PO email
  subject?: string;            // email subject
  sourceFile?: string;         // attachment filename the PO was read from
  poNumber?: string;
  customer?: string;
  orderId?: string;            // id of the created order (when result === 'created')
  orderBol?: string;           // BOL of the created order
  amount?: number;             // order amount
  productSummary?: string;     // products on the order
  result: 'created' | 'duplicate' | 'skipped' | 'updated';
  note?: string;               // reason when duplicate / skipped / updated
}

/** An emailed PO awaiting operator review/approval. The Gmail scan extracts it
 *  and the app queues it here INSTEAD of auto-creating an order; the operator
 *  reviews + corrects it in the scan modal, then approves (creates the order)
 *  or dismisses it from the Email Center. */
export interface PoPendingImport {
  id: string;
  createdAt: string;           // ISO — when queued for review
  sourceEmailId?: string;      // Gmail message id (links to the inbox-feed email)
  receivedAt?: string;         // email date
  fromEmail?: string;
  subject?: string;
  sourceFile?: string;         // attachment name or "(email body)"
  poNumber?: string;
  customer?: string;           // extracted buyer name (for the table)
  extraction: any;             // ExtractedPO-shaped payload fed into the review modal
}

/** One email in the read-only inbox feed (rolling ~7-day window), written by the
 *  Gmail scan so operators can read + triage the PO inbox inside SweetPro without
 *  opening Gmail. READ-ONLY: the app never modifies the real mailbox. */
export interface InboxFeedItem {
  id: string;                  // Gmail message id
  receivedAt: string;          // ISO
  internalDateMs?: number;     // epoch ms (for pruning / sorting)
  fromName?: string;
  fromEmail?: string;
  subject?: string;
  snippet?: string;            // Gmail one-line preview
  body?: string;               // plain-text body, capped (the in-app viewer content)
  hasAttachments?: boolean;
  attachments?: { filename: string; mimeType: string }[];
  /** AI suggestion for order-related mail; 'none' for everything else. */
  suggestion?: 'new_po' | 'amendment' | 'cancellation' | 'none';
  /** Sender bucket: customer (buyer), internal (Sucro employee) or logistics
   *  (a known carrier). Internal/logistics senders never get a new_po suggestion. */
  senderCategory?: 'customer' | 'internal' | 'logistics';
  poNumber?: string;           // referenced PO when order-related
  customer?: string;           // buyer identified from participant domains/signatures
  carrier?: string;            // freight carrier identified from participants/body
}

/** Operator triage state for an inbox-feed email (client-owned, synced). Absence
 *  of an entry means the email is still "open" in the feed. */
export interface InboxTriage {
  id: string;                  // Gmail message id (matches InboxFeedItem.id)
  status: 'handled' | 'dismissed';
  updatedAt: string;
}

/** A change to an existing order detected from an emailed amendment/cancellation,
 *  held in a review queue (Email Center) until the operator applies or dismisses it. */
export interface PoAmendment {
  id: string;
  createdAt: string;           // ISO — when the amendment was queued for review
  receivedAt?: string;         // email date
  fromEmail?: string;
  subject?: string;
  sourceFile?: string;         // attachment name or "(email body)"
  sourceEmailId?: string;      // Gmail message id of the email (= InboxFeedItem.id)
  poNumber?: string;           // the existing PO being amended
  customer?: string;
  orderId?: string;            // matched order (absent when status === 'unmatched')
  orderBol?: string;
  /** 'appointment' = the email's purpose is a pickup/delivery TIME request or
   *  confirmation (rendered in the Email Center's dedicated Appointment
   *  Requests table, not Order Amendments). Legacy appointment rows predate
   *  this value and carry kind 'amendment' + requestedApptTime — the UI filter
   *  treats those as appointments too. */
  kind: 'amendment' | 'cancellation' | 'appointment';
  // Requested change (only the fields that change are set):
  newShipmentDate?: string;
  newDeliveryDate?: string;
  newQuantityMt?: number;
  newSplitNumber?: string;     // split # from an internal / "Stock Request" email
  cancel?: boolean;
  summary?: string;            // model's one-line description
  /** Appointment suggestion — set when a carrier-confirmed appointment time
   *  could NOT be booked automatically (slot taken). Applying the amendment
   *  books the suggested (or requested, if freed) time. */
  requestedApptDate?: string;  // ISO date of the requested appointment
  requestedApptTime?: string;  // requested time (24h HH:MM) that was unavailable
  suggestedApptTime?: string;  // nearest free slot the app suggests instead
  apptLocation?: string;       // Hamilton / Vancouver scheduler the slot is in
  // Before-values captured at match time, for the review diff:
  prevShipmentDate?: string;
  prevDeliveryDate?: string;
  prevQuantityMt?: number;
  prevSplitNumber?: string;
  prevStatus?: string;
  status: 'pending' | 'applied' | 'dismissed' | 'unmatched';
  appliedAt?: string;
}

/* ====================================================================== */
/* Return Orders — track product being returned after it has shipped.     */
/* Mirrors the Order shape so the existing UI patterns translate.         */
/* BOL numbers always start with "R" followed by 6 digits (R000001+).     */
/* ====================================================================== */
export interface ReturnOrder {
  id: string;
  /** Return BOL number: "R000123". Generated server-side on save. */
  bolNumber: string;
  /** BOL of the original outbound shipment this return is against. */
  originalBolNumber: string;
  /** Link to the invoice the line items / pricing came from. */
  originalInvoiceId?: string;
  customer: string;
  product: string;
  contractNumber?: string;
  po: string;
  /** ISO yyyy-mm-dd; when the return order was created. */
  date: string;
  /** ISO date when the product is expected to ship back. */
  shipmentDate?: string;
  /** ISO date the goods are expected to arrive at the return location. */
  deliveryDate?: string;
  /** Statuses mirror Order so the order detail card can render either type. */
  status: 'Open' | 'Confirmed' | 'Cancelled' | 'Completed';
  /** Line items copied from the source invoice / order. */
  lineItems: OrderLineItem[];
  /** Credit amount (positive number; sign-flip happens at invoice creation). */
  amount: number;
  carrier?: string;
  /** Free-form: options come from the Shipping Terms table (ShippingTerm.name). */
  shippingTerms?: string;
  location?: string;
  splitNumber?: string;
  currency?: string;
  palletType?: 'CHEP' | 'One Way' | '';
  hidden?: boolean;
  shipToLocationId?: string;
  /** Free-text reason — required when the return order is created. */
  reasonForReturn: string;
}

export const INITIAL_CARRIERS: Carrier[] = [
  { id: 'CARR-001', carrierNumber: '1001', name: 'FastTruck', contactEmail: 'ops@fasttruck.com', contactPhone: '555-0101', defaultLocationCode: '100' },
  { id: 'CARR-002', carrierNumber: '1002', name: 'WestLogistics', contactEmail: 'dispatch@westlog.com', contactPhone: '555-0102', defaultLocationCode: '200' },
  { id: 'CARR-003', carrierNumber: '1003', name: 'Maersk', contactEmail: 'support@maersk.com', contactPhone: '555-0103', defaultLocationCode: '200' },
];

/** A user-managed shipping-terms entry (e.g. FOB, DAP, FCA, custom names).
 *  Populates the Shipping Terms dropdown on the Customer Quote page and
 *  lives in its own table on the Supply Chain page. */
export interface ShippingTerm {
  id: string;
  name: string;        // short code, e.g. "FCA"
  description: string; // free-text description shown next to the dropdown
}

export const INITIAL_SHIPPING_TERMS: ShippingTerm[] = [
  { id: 'ST-001', name: 'FOB', description: 'Free On Board — seller delivers to port; buyer takes on freight + risk' },
  { id: 'ST-002', name: 'DAP', description: 'Delivered At Place — seller pays freight; buyer handles import duties' },
  { id: 'ST-003', name: 'DDP', description: 'Delivered Duty Paid — seller pays freight + import duties' },
  { id: 'ST-004', name: 'FCA', description: 'Free Carrier — seller delivers to carrier at named place' },
];

/* ====================================================================== */
/* Email Center — outbound transactional emails (order confirmations, BOLs */
/* COAs, invoices) + their audit log. Powered by Resend.                  */
/* ====================================================================== */

export type EmailDocumentType = 'order_confirmation' | 'bol' | 'coa' | 'invoice' | 'return_order_confirmation' | 'sample_request';
export type EmailStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'bounced';

export interface EmailLog {
  id: string;
  type: EmailDocumentType;
  /** Source record this email is about (one of these will be set). */
  orderId?: string;
  shipmentId?: string;
  invoiceId?: string;
  /** Snapshot of intended recipient + the actual recipient when test-mode is on. */
  customerName: string;
  recipientTo: string[];
  recipientCc?: string[];
  actualRecipientTo: string[]; // What was actually sent — differs from recipientTo when test-mode reroutes
  subject: string;
  attachmentFilename?: string;
  attachmentSizeBytes?: number;
  status: EmailStatus;
  providerMessageId?: string; // Resend's message id
  error?: string;
  /** Stable key — e.g. "order_confirmation:ORD-123" — prevents double sends. */
  idempotencyKey: string;
  attemptCount: number;
  testMode: boolean; // Was this send routed through test mode?
  triggeredBy: 'automation' | 'manual' | 'retry';
  triggeredByUser?: string;
  createdAt: string;
  sentAt?: string;
}

export interface EmailSettings {
  id: string; // always "settings" (single-doc collection)
  /** Master kill switch — when false, no sends happen at all. */
  enabled: boolean;
  /** When true, every send is rerouted to testAddress with [TEST] subject prefix. */
  testMode: boolean;
  testAddress: string;
  /** Display name shown in From header, e.g. "Sucro Canada Sales". */
  fromName: string;
  /** Defaults pulled from server env when blank. */
  fromAddress?: string;
  replyToAddress?: string;
  /** Always BCC these on every send (internal audit trail). */
  internalCc: string[];
  /** When true, emailed POs above autoApproveMinConfidence whose customer
   *  matches a known customer are auto-created as Open orders, bypassing the
   *  review queue. Off by default — operator opts in once they trust the scan. */
  autoApproveEmailedPos?: boolean;
  /** Minimum extraction confidence (0..1) required to auto-approve. Default 0.85. */
  autoApproveMinConfidence?: number;
  /** Per-event auto-send toggles. Off by default — operator turns each on
   *  from the Email Center once they're comfortable with the test sends. */
  triggers: {
    orderConfirmationOnConfirmed: boolean;
    /** BOL emailed when the linked order is Completed & Billed. */
    bolOnCompletedAndBilled: boolean;
    /** Certificate of Analysis emailed when the linked order is Completed
     *  & Billed. Lot codes from the shipment drive the spec values. */
    coaOnCompletedAndBilled: boolean;
    invoiceOnBilled: boolean;
  };
}

export const INITIAL_EMAIL_SETTINGS: EmailSettings = {
  id: 'settings',
  enabled: true,
  testMode: true,
  testAddress: '', // user fills in via Email Center UI
  fromName: 'Sucro Canada',
  fromAddress: '', // server fills from env when blank
  replyToAddress: '',
  internalCc: [],
  autoApproveEmailedPos: false,
  autoApproveMinConfidence: 0.85,
  triggers: {
    orderConfirmationOnConfirmed: false,
    bolOnCompletedAndBilled: false,
    coaOnCompletedAndBilled: false,
    invoiceOnBilled: false,
  },
};

export const INITIAL_SUPPLY_CHAIN: SupplyChainComponent[] = [
  { id: 'SC-001', component: 'Ocean Freight', provider: 'Maersk', totalCostCad: 4500, weightPerLoadMt: 22 },
  { id: 'SC-002', component: 'Port Handling', provider: 'Port of Vancouver', totalCostCad: 850, weightPerLoadMt: 22 },
  { id: 'SC-003', component: 'Transloading', provider: 'Vancouver Transloading', totalCostCad: 1200, weightPerLoadMt: 22 },
  { id: 'SC-004', component: 'Last Mile Delivery', provider: 'Local Trucking', totalCostCad: 650, weightPerLoadMt: 22 },
];

export const INITIAL_FREIGHT_RATES: FreightRate[] = [
  { id: 'FR-001', origin: 'Hamilton', destination: 'Toronto', provider: 'FastTruck', cost: 850, freightType: 'Dry Van', mtPerLoad: 22 },
  { id: 'FR-002', origin: 'Hamilton', destination: 'Montreal', provider: 'FastTruck', cost: 1200, freightType: 'Dry Van', mtPerLoad: 22 },
  { id: 'FR-003', origin: 'Vancouver', destination: 'Calgary', provider: 'WestLogistics', cost: 2500, freightType: 'Bulk', mtPerLoad: 28 },
  { id: 'FR-004', origin: 'Vancouver', destination: 'Edmonton', provider: 'WestLogistics', cost: 2800, freightType: 'Bulk', mtPerLoad: 28 },
];

export const INITIAL_CONTRACTS: Contract[] = [
  {
    id: 'CON-001',
    contractNumber: '2024-001',
    customerNumber: 'CUST-001',
    customerName: 'Alberta Honey Co Op',
    contractVolume: 500,
    volumeTaken: 0,
    volumeOutstanding: 500,
    startDate: '2024-01-01',
    endDate: '2024-12-31',
    skuName: 'Bulk Fine Granulated',
    origin: 'Hamilton',
    destination: 'Calgary',
    finalPrice: 1250.50,
    currency: 'CAD'
  }
];

export const INITIAL_TRANSFERS: Transfer[] = [];

export const INITIAL_INVOICES: Invoice[] = [];

export const INITIAL_ORDERS: Order[] = [];

export interface ConferenceAttendee {
  id: string;
  personId: string; // References Person.id from People table
  name: string;
  email: string;
  phone?: string;
}

export interface CustomerAttendeeDetail {
  id: string;
  name: string;
  email: string;
  phone?: string;
}

export interface MeetingFollowUp {
  id: string;
  text: string;
  completed: boolean;
  createdAt: string;
  /** Person.id who does the follow-up (gets the reminder). Blank = meeting owner. */
  assigneeId?: string;
  /** When to email the reminder — local business time, "YYYY-MM-DDTHH:mm". */
  reminderAt?: string;
}

export interface ConferenceMeeting {
  id: string;
  conferenceId: string;
  date: string; // Conference date (YYYY-MM-DD)
  time: string; // Meeting START time (HH:mm)
  /** Meeting end time (HH:mm). Meeting times are in the conference's local time zone. */
  endTime?: string;
  /** Street address of the meeting venue (restaurant, golf course…). */
  address?: string;
  meetingType?: 'Breakfast Meeting' | 'Lunch Meeting' | 'Dinner Meeting' | 'Golf' | 'Other';
  /** A reservation must be booked for this meeting. */
  reservationRequired?: boolean;
  meetingName: string;
  meetingOwner?: string; // Person ID of the sales employee responsible
  attendees: string[]; // Array of Person IDs (sales employees)
  customerAttendees: string[]; // Legacy: Array of customer IDs
  customerAttendeeDetails: CustomerAttendeeDetail[]; // New: typed customer attendee entries
  location: string;
  notes?: string;
  customerId?: string;
  followUps: MeetingFollowUp[];
}

export interface Conference {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  location: string;
  address?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  attendees: ConferenceAttendee[];
  meetings: ConferenceMeeting[];
  createdAt?: string;
  status?: 'Planned' | 'In Progress' | 'Completed';
  /** IANA time zone of the conference (e.g. "America/New_York"). All meeting
   *  times and follow-up reminders are in this local time. */
  timeZone?: string;
  /** Registration / attendance cost per attendee. */
  costPerAttendee?: number;
  costCurrency?: string;
}

export const INITIAL_CONFERENCES: Conference[] = [];

export const INITIAL_PEOPLE: Person[] = [
  { id: 'PERSON-001', name: 'John Smith', email: 'john.smith@sucrosourcing.com', phone: '555-0101', department: 'sales', salespersonNumber: 'SP-001' },
  { id: 'PERSON-002', name: 'Sarah Johnson', email: 'sarah.johnson@sucrosourcing.com', phone: '555-0102', department: 'sales', salespersonNumber: 'SP-002' },
  { id: 'PERSON-003', name: 'Mike Chen', email: 'mike.chen@sucrosourcing.com', phone: '555-0103', department: 'operations' },
  { id: 'PERSON-004', name: 'Lisa Brown', email: 'lisa.brown@sucrosourcing.com', phone: '555-0104', department: 'logistics' },
  { id: 'PERSON-005', name: 'David Wilson', email: 'david.wilson@sucrosourcing.com', phone: '555-0105', department: 'customer service' },
];

/** Which futures TERMINAL (contract month) applies to each calendar month —
 *  reference table shown on the Finance page and used by the quote page's
 *  Contract Start / Contract End dropdowns. */
export const MONTH_TERMINALS: Record<string, string> = {
  Jan: 'Mar', Feb: 'Mar', Mar: 'Mar', Apr: 'Mar', May: 'Mar',
  Jun: 'May', Jul: 'May',
  Aug: 'Jul', Sep: 'Jul', Oct: 'Jul',
  Nov: 'Oct', Dec: 'Oct',
};

export interface QASpecifications {
  brix: string;
  granulation: string;
  color: string;
  ash: string;
  turbidity: string;
  moisture: string;
  /** COA standards — printed in the Certificate of Analysis spec column. */
  ph?: string;
  temperature?: string;
  invert?: string;
  sucrose?: string;
  sensorial?: string;
}

export interface ArtworkApproval {
  id: string;
  artworkUrl: string;
  artworkFilename: string;
  sentTo: string;
  sentToName: string;
  sentAt: string;
  status: 'pending' | 'approved' | 'rejected';
  respondedAt?: string;
  notes?: string;
}

export interface QADocument {
  id: string;
  url: string;
  filename: string;
  uploadedAt: string;
}

export interface BOMItem {
  id: string;
  materialName: string;
  materialCode?: string;
  category: 'Raw Material' | 'Packaging' | 'Label' | 'Additive' | 'Labour' | 'Other';
  quantity: number;
  unit: 'kg' | 'g' | 'pcs' | 'rolls' | 'sheets' | 'liters' | 'ml' | 'hours';
  /** Material units used per selling unit (Quantity Used per Unit). */
  supplier?: string;
  costPerUnit?: number;
  currency?: 'CAD' | 'USD';
  shrinkage?: number; // % material loss during production
  notes?: string;
}

export interface QAProduct {
  id: string;
  /** Active box on the product card (Product Details). false = retired: hidden
   *  from the Products table and every product dropdown, and can't be added to
   *  an order or invoice. Blank (saved before the box existed) = active. Read
   *  through utils/productActive isQaProductActive. */
  active?: boolean;
  productCode?: string; // Uniform 6-digit catalog code; mirrors the matching SKU.productCode
  skuId: string;
  skuName: string;
  productGroup: string;
  category: 'Conventional' | 'Organic';
  location: string;
  netWeightKg?: number;
  grossWeightKg?: number;
  maxColor: number;
  /** The bulk sugar this product is made from (a QA product id whose sugar type
   *  is a bulk product) — set in the Bill of Materials section. */
  bulkSugarQaId?: string;
  approverQAId?: string;
  approverSalesId?: string;
  approverOperationsId?: string;
  specifications: QASpecifications;
  packagingSupplier: string;
  packagingPictureUrls: string[];
  packagingPictureFilenames: string[];
  artworkUrl?: string;
  artworkFilename?: string;
  artworkApprovals: ArtworkApproval[];
  upcCode: string;
  upcImageUrl?: string;
  upcImageFilename?: string;
  ti?: number;
  hi?: number;
  unitsPerPallet?: number;
  specSheets: QADocument[];
  certificates: QADocument[];
  pol?: string; // Port of Loading
  billOfMaterials?: BOMItem[];
  sugarType?: string; // e.g. Granulated, Liquid, Icing, Brown, Yellow
  productFormat?: string; // Format field (e.g. Bulk, Bagged, Tote, Liquid)
  // Packaging hierarchy — only meaningful when productGroup === 'Packaged'.
  // A selling unit is what the end-customer buys (e.g. a 1 kg retail bag);
  // a case pack groups multiple selling units for shipping (e.g. 12 × 1 kg = 12 kg case).
  casePackQuantity?: number;   // selling units per case
  casePackKg?: number;         // total kg per case pack
  sellingUnitQuantity?: number; // selling units per shippable unit (carton / bundle)
  sellingUnitKg?: number;      // kg per selling unit
  warehouse?: string;          // Storage warehouse for this product (feeds Stock Requests)
  commodityGroup?: string;     // Commodity group / CMY (feeds Stock Requests)
  terminal?: string;           // Terminal code for this product
  terminalName?: string;       // Terminal name for this product
}

export const INITIAL_QA_PRODUCTS: QAProduct[] = [];

export interface SugarType {
  id: string;
  name: string;
  abbreviation: string;
  /** QATemplate.id of the Certificate-of-Analysis template to use for this sugar
   *  type (e.g. a liquid COA vs a granulated COA). Empty = fall back to the
   *  liquid/granulated name heuristic. */
  coaTemplateId?: string;
}

export const INITIAL_SUGAR_TYPES: SugarType[] = [
  { id: 'ST-001', name: 'Granulated', abbreviation: 'GC' },
  { id: 'ST-002', name: 'Liquid', abbreviation: 'LC' },
  { id: 'ST-003', name: 'Icing', abbreviation: 'IC' },
  { id: 'ST-004', name: 'Brown', abbreviation: 'BR' },
  { id: 'ST-005', name: 'Yellow', abbreviation: 'YW' },
  { id: 'ST-006', name: 'Molasses', abbreviation: 'ML' },
];

export interface PackagingFormat {
  id: string;
  name: string;
  code: string; // short identifier (e.g. "BAG", "TOT", "BLK")
  description: string;
  packagingLine: string;
  location: string;
}

export const INITIAL_PACKAGING_FORMATS: PackagingFormat[] = [];

export interface FormulaToken {
  id: string;
  type: 'field' | 'literal' | 'productGroup' | 'productGroupCode' | 'sugarType' | 'sugarTypeAbbr';
  value: string;   // Field key (e.g., 'productFormat'), literal text, or specific value (e.g., 'Bulk')
  label: string;   // Display label in the builder
}

export interface NamingFormula {
  id: string;
  type: 'Product Name' | 'Short Form';
  name: string;
  condition: string; // e.g., "Default", "Product Group = Bulk", "Sugar Type = Molasses"
  formula: string;   // Display string e.g., "{NetWeight}kg {SugarAbbr}{C/B}{MaxColor}"
  tokens?: FormulaToken[]; // Structured tokens (preferred over formula string when present)
  description?: string;
  priority: number;  // Lower = applied first
}

export const INITIAL_NAMING_FORMULAS: NamingFormula[] = [
  {
    id: 'NF-001',
    type: 'Product Name',
    name: 'Default Product Name',
    condition: 'Default',
    formula: '{Net Weight (KG)}kg {Product Format} {Sugar Type} {Conv./Organic} {Max Color}',
    tokens: [
      { id: 't1', type: 'field', value: 'netWeightKg', label: 'Net Weight (KG)' },
      { id: 't2', type: 'literal', value: 'kg ', label: '"kg "' },
      { id: 't3', type: 'field', value: 'productFormat', label: 'Product Format' },
      { id: 't4', type: 'literal', value: ' ', label: '" "' },
      { id: 't5', type: 'field', value: 'sugarType', label: 'Sugar Type' },
      { id: 't6', type: 'literal', value: ' ', label: '" "' },
      { id: 't7', type: 'field', value: 'category', label: 'Conv./Organic' },
      { id: 't8', type: 'literal', value: ' ', label: '" "' },
      { id: 't9', type: 'field', value: 'maxColor', label: 'Max Color' },
    ],
    description: 'Standard product name with weight, packaging, sugar type, category and color',
    priority: 10,
  },
  {
    id: 'NF-002',
    type: 'Short Form',
    name: 'Default Short Form',
    condition: 'Default',
    formula: '{Net Weight (KG)}kg {Sugar Type Abbr}{C/B}{Max Color}',
    tokens: [
      { id: 't1', type: 'field', value: 'netWeightKg', label: 'Net Weight (KG)' },
      { id: 't2', type: 'literal', value: 'kg ', label: '"kg "' },
      { id: 't3', type: 'field', value: 'sugarTypeAbbreviation', label: 'Sugar Type Abbreviation' },
      { id: 't4', type: 'field', value: 'coChar', label: 'C/B Character' },
      { id: 't5', type: 'field', value: 'maxColor', label: 'Max Color' },
    ],
    description: 'Standard short form with weight prefix',
    priority: 30,
  },
  {
    id: 'NF-003',
    type: 'Short Form',
    name: 'Bulk Short Form',
    condition: 'Product Group = Bulk',
    formula: '{Sugar Type Abbr}{C/B}{Max Color}',
    tokens: [
      { id: 't1', type: 'field', value: 'sugarTypeAbbreviation', label: 'Sugar Type Abbreviation' },
      { id: 't2', type: 'field', value: 'coChar', label: 'C/B Character' },
      { id: 't3', type: 'field', value: 'maxColor', label: 'Max Color' },
    ],
    description: 'Bulk products omit the weight prefix',
    priority: 20,
  },
  {
    id: 'NF-004',
    type: 'Short Form',
    name: 'Molasses Short Form',
    condition: 'Sugar Type = Molasses',
    formula: 'MOL',
    tokens: [
      { id: 't1', type: 'literal', value: 'MOL', label: '"MOL"' },
    ],
    description: 'Molasses products use the fixed short form "MOL"',
    priority: 10,
  },
];

export interface LotCode {
  id: string;
  lotNumber: string;
  tankNumber: string;
  date: string;
  julianDate: string;
  category: 'Conventional' | 'Organic' | '';
  productGroup: string;
  silo: 'East' | 'West' | 'North' | 'South' | '';
  /** Load number appended to the generated lot code (…-[Silo][loadNumber]). */
  loadNumber?: string;
  /** Railcar load — the lot code uses "RC" in place of the product-group code. */
  railcar?: boolean;
  brix: string;
  ph: string;
  color: string;
  temperature: string;
  invert: string;
  ash: string;
  moisture: string;
  flavourOdourOk: 'Yes' | 'No' | '';
  testerId: string;
  testerName: string;
  notes: string;
  weeklyVerification: string;
  sugarType: string;
  countryOfOrigin: string;
  bolNumber: string;
  customerPo: string;
  createdAt: string;
  // Loading-log fields shared/typed by sugar type (mirror the Liquid Loads /
  // Granulated Loads sheets). Optional so legacy rows and the two sugar-type
  // column sets can each surface only the ones they use.
  customerName?: string;
  qtyMt?: string;
  exitTime?: string;
  // Liquid loading-log extras.
  arrivalTime?: string;         // Arrival Time
  carrierName?: string;         // Carrier Name
  trailerNumber?: string;       // Trailer #
  loaderName?: string;          // Loader Name
  // Granulated loading-log extras.
  loadedFrom?: string;          // Loaded From:
  sugarUsed?: string;           // Sugar Used:
  tempLoadingBay?: string;      // Temperature at loading Bay °C
  atmosphericTemp?: string;     // Atmospheric Temperature °C
  colorConfirmedCoa?: string;   // Color confirmed on COA %
  moistureConfirmedCoa?: string; // Moisture confirmed on COA %
  sucrose?: string;             // Sucrose %
  foreignMaterial?: string;     // Foreign Material Identified Y/N
  sievingResults?: string;      // Sieving Results
  sugarLumpsGrams?: string;     // Sugar Lumps collected during loading (grams)
  initials?: string;
}

export const INITIAL_LOT_CODES: LotCode[] = [];

export interface Vendor {
  id: string;
  vendorNumber: string;
  name: string;
  category: string; // same categories as Person.department
  contactEmail?: string;
  contactPhone?: string;
  notes?: string;
  paymentTerms?: string; // Payment terms (e.g. "Net 30", "2% / Net 15")
}

export const INITIAL_VENDORS: Vendor[] = [];

export interface ChepPalletMovement {
  id: string;
  date: string;
  location: string;
  type: 'in' | 'out';
  quantity: number;
  reference: string;
  notes?: string;
}

export const INITIAL_CHEP_PALLET_MOVEMENTS: ChepPalletMovement[] = [];

export interface SalesLeadFollowUp {
  id: string;
  date: string;
  description: string;
  infoSent: string;
  completed: boolean;
}

export interface SalesLead {
  id: string;
  customerName: string;
  product: string;
  volume: number;
  location: string;
  salespersonId: string;
  contactName?: string;
  contactEmail?: string;
  contactPhone?: string;
  notes?: string;
  status: 'New' | 'In Progress' | 'Qualified' | 'Closed Won' | 'Closed Lost';
  followUps: SalesLeadFollowUp[];
  createdAt: string;
  source?: string;
  /** Quotes saved for this prospect from the Customer Quote page. */
  savedQuotes?: SavedQuote[];
  /** Catalog key (QA product id, else SKU id) of the selected product. The
   *  source of truth: `product` holds its short form (GC100, LC325) for leads
   *  saved since Dec 2026, the format-only catalog name ("Bulk") on older ones. */
  productKey?: string;
  /** FiscalYear.id the lead belongs to. Unset = derived from createdAt. */
  fiscalYearId?: string;
  /** Expected margin (CAD/MT), like Contract.margin. */
  margin?: number;
  /** Ocean freight on the raw sugar (USD/MT), like Contract.oceanFreightUsdMt. */
  oceanFreightUsdMt?: number;
}

export const INITIAL_SALES_LEADS: SalesLead[] = [];

export interface SampleRequestFollowUp {
  id: string;
  date: string;
  description: string;
  completed: boolean;
}

export interface SampleRequest {
  id: string;
  customer: string;
  shipmentDate: string;
  sampleProduct: string;
  location: string;
  salespersonId: string;
  notes?: string;
  status: 'Pending' | 'Shipped' | 'Delivered' | 'Cancelled';
  followUps: SampleRequestFollowUp[];
  createdAt: string;
  /** Catalog key (QA product id, else SKU id) of the selected sample product.
   *  `sampleProduct` then holds that product's full display name. Needed
   *  because catalog names are format-only ("Bulk") and shared by many products. */
  sampleProductKey?: string;
  /** Person.id (department 'QA') at the sample's location who ships it. */
  qaRepId?: string;
  /** Sample is to be mailed/couriered to the address below. */
  mailSample?: boolean;
  /** Ship-to / mailing address for the sample. */
  attention?: string;
  address?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  country?: string;
  /** When the request was last emailed to the QA rep (Submit Sample Request). */
  requestedAt?: string;
  /** How many samples to send. */
  numberOfSamples?: number;
  /** Weight of each sample, kg. */
  sampleWeightKg?: number;
  /** Courier tracking number once mailed. */
  trackingNumber?: string;
}

export const INITIAL_SAMPLE_REQUESTS: SampleRequest[] = [];

export interface QATemplate {
  id: string;
  name: string;
  type: 'Bill of Lading' | 'Certificate of Analysis' | 'Packing List' | 'Bag ID Report' | 'Scale Ticket' | 'Order Confirmation' | 'Return Order Confirmation' | 'Sample Request' | 'Other';
  googleSheetUrl: string;
  description?: string;
  /** Logo printed on documents built from this template (e.g. the COA's top-right
   *  logo area). Stored inline as a downscaled PNG data URL so documents can draw
   *  it synchronously; '' = no logo. */
  logoDataUrl?: string;
  createdAt: string;
  updatedAt: string;
}

export const INITIAL_QA_TEMPLATES: QATemplate[] = [];

// ── Fiscal Year / Finance ──

export interface FiscalPeriod {
  id: string;
  periodNumber: number; // 1-12
  name: string;         // e.g. "Period 1", "January"
  startDate: string;
  endDate: string;
}

export interface FiscalQuarter {
  id: string;
  quarterNumber: number; // 1-4
  name: string;          // e.g. "Q1"
  startDate: string;
  endDate: string;
  budgetLockDate: string;
}

export interface FiscalYear {
  id: string;
  name: string;          // e.g. "FY 2026"
  startDate: string;
  endDate: string;
  budgetLockDate: string;
  quarters: FiscalQuarter[];
  periods: FiscalPeriod[];
}

export const INITIAL_FISCAL_YEARS: FiscalYear[] = [];

// ── Sales Forecast ──

export interface ForecastEntry {
  periodIndex: number;  // 0-11 for monthly, 0-51 for weekly
  value: number;        // MT
}

export interface CustomerForecastLine {
  id: string;
  productName: string;
  location: string;
  entries: ForecastEntry[];
  /** Margin / MT (CAD) per period — same period scheme as `entries`
   *  (12 months, or 52 weeks when the forecast is Weekly). */
  marginEntries?: ForecastEntry[];
}

export interface CustomerForecast {
  id: string;
  customerId: string;
  customerNumber: string;
  customerName: string;
  location: string;
  fiscalYearId: string;
  type: 'Forecast' | 'Budget';
  viewMode: 'Monthly' | 'Weekly';
  lines: CustomerForecastLine[];
  annualForecast: number;  // sum of all line entries
}

export const INITIAL_CUSTOMER_FORECASTS: CustomerForecast[] = [];

// ── Customer Groups ──

export interface CustomerGroup {
  id: string;
  groupCode: string;
  name: string;
  notes?: string;
}

export const INITIAL_CUSTOMER_GROUPS: CustomerGroup[] = [];
