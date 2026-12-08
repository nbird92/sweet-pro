import jsPDF from 'jspdf';
import type { Shipment, Order, Customer, Carrier, Location, ShipToLocation, LotCode, QAProduct } from './types';
import { renderBolInto } from './bolPdf';
import { renderCoaInto } from './coaPdf';
import { renderPackingListInto } from './packingListPdf';
import { renderBagIdReportInto } from './bagIdReportPdf';
import { renderScaleTicketInto } from './scaleTicketPdf';
import { renderProFormaInto, type ProFormaData } from './proFormaPdf';
import { renderReversalInto, type ReversalData } from './reversalPdf';

export interface GenerateDocumentPackageParams {
  shipment: Shipment;
  order?: Order;
  customer?: Customer;
  carrier?: Carrier;
  shipFromLocation?: Location;
  shipToLocation?: ShipToLocation;
  lotCodes: LotCode[];
  qaProducts: QAProduct[];
  /** Include the Bag ID Report page. Only true when the invoice/order carries
   *  packaged or tote products (bulk/liquid loads have no bag IDs). */
  includeBagIdReport: boolean;
  /** Catalog-resolved product for the COA page (see renderCoaInto). */
  coaProduct?: { label: string; units: string; qaProduct?: QAProduct };
  /** Logo from the linked COA template, for the COA page. */
  coaLogoDataUrl?: string;
  /** Carrier name + email for the COA page (lot's loading-log carrier first). */
  coaCarrier?: { name: string; email: string };
  /** Scale Ticket Shipping/Receiving box to mark (invoice-table packages: 'shipping'). */
  scaleTicketDirection?: 'shipping' | 'receiving';
  /** Scale Ticket Item Code: catalog code(s) of the item(s) shipped, comma-separated. */
  scaleTicketItemCode?: string;
  /** Invoice packages: a Pro Forma Invoice page, placed first. */
  proForma?: ProFormaData;
  /** A reversed invoice's package: the Reversal Document, placed before everything. */
  reversal?: ReversalData;
}

/**
 * Build ONE multi-page PDF containing the full shipping document package, one
 * document per page (an invoice's package starts with its Reversal Document
 * when it was reversed, then its Pro Forma Invoice), in this order:
 *   1. Bill of Lading
 *   2. Certificate of Analysis
 *   3. Packing List
 *   4. Bag ID Report   (only when includeBagIdReport — packaged / tote products)
 *   5. Scale Ticket    (gross / tare / net + item code when known)
 * Each document type mirrors a template type in the QA Templates table.
 */
export function generateDocumentPackagePdf(params: GenerateDocumentPackageParams): { blobUrl: string; filename: string } {
  const { shipment, order, customer, carrier, shipFromLocation, shipToLocation, lotCodes, qaProducts, includeBagIdReport, scaleTicketDirection, scaleTicketItemCode, coaProduct, coaLogoDataUrl, coaCarrier, proForma, reversal } = params;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });

  // One render step per document; each draws onto the current page. addPage()
  // starts a fresh page before every document after the first. The Bag ID Report
  // is included only for packaged / tote shipments.
  const steps: Array<() => void> = [
    () => renderBolInto(doc, { shipment, order, customer, carrier, shipFromLocation, shipToCustomer: customer, shipToLocation, qaProducts, lotCodes }),
    () => renderCoaInto(doc, { shipment, order, customer, shipFromLocation, shipTo: shipToLocation, lotCodes, qaProducts, product: coaProduct, carrierName: coaCarrier?.name, carrierEmail: coaCarrier ? coaCarrier.email : (carrier?.contactEmail || ''), logoDataUrl: coaLogoDataUrl }),
    () => renderPackingListInto(doc, { shipment, order, customer, shipFromLocation, shipToLocation, qaProducts }),
  ];
  if (proForma) steps.unshift(() => renderProFormaInto(doc, proForma));
  // A reversed invoice: the Reversal Document (it cancels the invoice) leads.
  if (reversal) steps.unshift(() => renderReversalInto(doc, reversal));
  if (includeBagIdReport) {
    steps.push(() => renderBagIdReportInto(doc, { shipment, order, customer, lotCodes, qaProducts }));
  }
  steps.push(() => renderScaleTicketInto(doc, { shipment, order, customer, carrier, shipFromLocation, direction: scaleTicketDirection, itemCode: scaleTicketItemCode }));

  steps.forEach((step, i) => {
    if (i > 0) doc.addPage();
    step();
  });

  const bolNum = shipment.bol || order?.bolNumber || '';
  const filename = `DocumentPackage_${bolNum || 'draft'}_${(shipment.customer || '').replace(/[^a-zA-Z0-9]/g, '_')}.pdf`;
  const blob = doc.output('blob');
  return { blobUrl: URL.createObjectURL(blob), filename };
}
