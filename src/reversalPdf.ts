import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { renderTemplateGridInto } from './templateGridPdf';
import { docTemplate } from './docTemplates';
import type { ProFormaData } from './proFormaPdf';

/** A reversed invoice's Reversal Document: the invoice's own Pro Forma values
 *  plus the reversal number from the invoice's Reversals field. */
export interface ReversalData {
  invoice: ProFormaData;
  reversalNo: string;
}

/**
 * Draw the Reversal Document (it cancels an invoice) onto the current page of
 * `doc`. Drawn from the "Reversal Document" template when it's loaded — its
 * tokens are the Pro Forma Invoice's plus {{reversal_no}}, {{shipment_date}}
 * and the per-line {{total_weight}} (MT). Otherwise a plain built-in page.
 */
export function renderReversalInto(doc: jsPDF, r: ReversalData): void {
  const d = r.invoice;
  const tpl = docTemplate('reversal');
  if (tpl) {
    renderTemplateGridInto(doc, tpl.grid, {
      tokens: {
        reversal_no: r.reversalNo, reversal_number: r.reversalNo,
        invoice_no: d.invoiceNo, contract_no: d.contractNo, invoice_date: d.invoiceDate, po: d.reference,
        shipment_date: d.bolDate, BOL_Date: d.bolDate, bol_number: d.bolNumber || '', bol: d.bolNumber || '',
        shipper_name: d.shipperName, shipper_address: d.shipperAddress, shipper_city_province: d.shipperCityProvince,
        consignee_name: d.consigneeName, consignee_tel: d.consigneeTel, consignee_email: d.consigneeEmail,
        corporate_name: d.corporateName || d.consigneeName,
        customer_corporate_address: d.customerAddress || '',
        currency: d.currency, total_invoice_amount: d.totalAmount,
        total_invoice_amount_written_long_form: d.totalInWords,
        payment_terms: d.paymentTerms || '', invoice_due_date: d.dueDate || '', CSR_Name: d.csrName || '',
      },
      // Qty is in MT, so the Unit Price is per MT (the per-unit price when unknown).
      items: d.lines.map(l => {
        const price = l.mtPrice || l.unitPrice;
        return {
          description: l.description, contract: l.contract, units: l.units, total_weight: l.mt || '',
          currency_unit_price: price, '$_Unit': price, unit_price: price, 'tax_%': l.tax, Invoice_line_Amount: l.amount,
        };
      }),
      itemTokens: ['total_weight', 'currency_unit_price', '$_Unit', 'unit_price', 'tax_%', 'Invoice_line_Amount'],
      logoDataUrl: d.logoDataUrl,
    });
    return;
  }
  const M = 14;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(20);
  doc.setTextColor('#141414');
  doc.text('Reversal Document', M, 20);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text(`This document cancels our invoice ${d.invoiceNo || ''}${d.bolDate ? ` dated ${d.bolDate}` : ''}.`, M, 28);
  autoTable(doc, {
    startY: 34,
    body: [
      ['Reversal No.', r.reversalNo], ['Invoice No.', d.invoiceNo], ['Contract No.', d.contractNo],
      ['Reference PO', d.reference], ['Customer', d.corporateName || d.consigneeName],
      ['BOL No.', d.bolNumber || ''], ['BOL Date', d.bolDate],
    ],
    theme: 'grid',
    styles: { fontSize: 9, cellPadding: 2.5, textColor: '#141414' },
    columnStyles: { 0: { fontStyle: 'bold', cellWidth: 45, fillColor: [245, 245, 245] } },
  });
  autoTable(doc, {
    startY: ((doc as any).lastAutoTable?.finalY || 34) + 6,
    head: [['Description of Goods', 'Contract #', 'Qty (MT)', 'Unit Price', 'Amount']],
    body: d.lines.map(l => [l.description, l.contract, l.mt || '', l.mtPrice || l.unitPrice, l.amount]),
    foot: [['Total', '', '', d.currency, d.totalAmount]],
    theme: 'grid',
    styles: { fontSize: 9, cellPadding: 2.5, textColor: '#141414' },
    headStyles: { fillColor: [20, 20, 20], textColor: [228, 227, 224] },
    footStyles: { fillColor: [245, 245, 245], textColor: [20, 20, 20], fontStyle: 'bold' },
  });
}
