import { jsPDF } from 'jspdf';
import { parseHtmlInert } from '@/lib/inertHtml';
import autoTable from 'jspdf-autotable';
import { Quote, ScopeItem, ChangeRequest, QuoteLineItem } from '@/types/project';
import { cleanVariationTitle, isVariationItem } from '@/lib/utils';
import { format } from 'date-fns';

function stripHtml(html: string): string {
  if (!html) return '';
  const isHtml = /<[a-z][\s\S]*>/i.test(html);
  if (!isHtml) return html;
  const div = parseHtmlInert(html);
  const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  const lines: string[] = [];
  let currentLine = '';
  let inListItem = false;
  let listItemHasContent = false;
  let node: Node | null = walker.nextNode();
  while (node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent || '';
      if (inListItem && !listItemHasContent && text.trim()) {
        currentLine += '• ' + text;
        listItemHasContent = true;
      } else {
        currentLine += text;
      }
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = (node as Element).tagName.toLowerCase();
      if (tag === 'li') {
        if (currentLine.trim()) lines.push(currentLine.trim());
        currentLine = '';
        inListItem = true;
        listItemHasContent = false;
      } else if (['p', 'br', 'h1', 'h2', 'h3'].includes(tag)) {
        if (currentLine.trim()) lines.push(currentLine.trim());
        currentLine = '';
      }
    }
    node = walker.nextNode();
  }
  if (currentLine.trim()) lines.push(currentLine.trim());
  return lines.join('\n');
}

export interface ProjectInfo {
  name: string;
  clientName: string;
  clientEmail: string;
  clientAddress?: string;
  tradeBusinessName?: string;
  tradeName?: string;
  tradeAddress?: string;
  tradePhone?: string;
  tradeWebsite?: string;
  abn?: string;
  registeredAddress?: string;
  logoBase64?: string;
  logoNaturalW?: number;
  logoNaturalH?: number;
}

interface LoadedLogo {
  base64: string;
  naturalW: number;
  naturalH: number;
}

async function loadLogoForPDF(url: string): Promise<LoadedLogo | null> {
  try {
    let base64 = url;

    // If it's not already a data URL, fetch and convert
    if (!url.startsWith('data:')) {
      const response = await fetch(url);
      if (!response.ok) return null;
      const blob = await response.blob();
      base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    }

    const { naturalW, naturalH } = await new Promise<{ naturalW: number; naturalH: number }>((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ naturalW: img.naturalWidth, naturalH: img.naturalHeight });
      img.onerror = () => resolve({ naturalW: 0, naturalH: 0 });
      img.src = base64;
    });
    return { base64, naturalW, naturalH };
  } catch {
    return null;
  }
}

export function generateQuotePDF(
  quote: Quote,
  project: ProjectInfo,
  scopeItems: ScopeItem[],
  changeRequests: ChangeRequest[] = [],
  quoteLineItems: QuoteLineItem[] = []
): jsPDF {
  const doc = new jsPDF();
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 15;
  let yPos = 20;

  // Colors - Professional dark text
  const textColor: [number, number, number] = [33, 33, 33];
  const mutedColor: [number, number, number] = [100, 100, 100];
  const lineColor: [number, number, number] = [200, 200, 200];

  // Title - Top Left
  doc.setTextColor(...textColor);
  doc.setFontSize(28);
  doc.setFont('helvetica', 'bold');
  doc.text('QUOTE', margin, yPos + 8);

  // Logo — Top Right only (no business text here)
  let logoBottomY = yPos;
  let logoLeftX = pageWidth - margin - 65; // fallback if no logo or on error
  let logoMidX = pageWidth - margin - 32.5; // fallback: centre of fallback logo area
  let logoRenderW = 65; // fallback width
  if (project.logoBase64) {
    try {
      const logoMaxW = 70;
      const logoMaxH = 35;
      let renderW = logoMaxW;
      let renderH = logoMaxH;
      if (project.logoNaturalW && project.logoNaturalH && project.logoNaturalH > 0) {
        const aspect = project.logoNaturalW / project.logoNaturalH;
        renderH = renderW / aspect;
        if (renderH > logoMaxH) {
          renderH = logoMaxH;
          renderW = renderH * aspect;
        }
      }
      logoLeftX = pageWidth - margin - renderW;
      logoMidX = logoLeftX + renderW / 2;
      logoRenderW = renderW;
      doc.addImage(project.logoBase64, logoLeftX, yPos - 2, renderW, renderH);
      logoBottomY = yPos + renderH;
    } catch {
      doc.setFontSize(14);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(...textColor);
      if (project.tradeBusinessName) {
        doc.text(project.tradeBusinessName, pageWidth - margin, yPos, { align: 'right' });
        logoBottomY = yPos + 8;
      }
    }
  } else if (project.tradeBusinessName) {
    doc.setFontSize(14);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...textColor);
    doc.text(project.tradeBusinessName, pageWidth - margin, yPos, { align: 'right' });
    logoBottomY = yPos + 8;
  }

  // Info section starts just below the logo
  yPos = logoBottomY + 4;

  // Three-column info section — all columns start at the same infoStartY
  const col1X = margin;
  const col2X = 75;
  const col3X = logoMidX; // centre point for centred text
  const col3W = logoRenderW; // wrap width = logo width
  const infoStartY = yPos;

  // Column 1: Client details
  let col1Y = infoStartY;
  doc.setTextColor(...textColor);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text(project.clientName, col1X, col1Y);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(...mutedColor);
  if (project.clientAddress) {
    const addressLines = doc.splitTextToSize(project.clientAddress, 55);
    doc.text(addressLines, col1X, col1Y + 5);
    col1Y += 5 + addressLines.length * 4.2;
  }

  // Column 2: Date, Quote Number, ABN — label stacked above value
  let col2Y = infoStartY;
  const createdDate = quote.createdAt instanceof Date ? quote.createdAt : new Date(quote.createdAt);

  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...mutedColor);
  doc.text('Date', col2X, col2Y);
  col2Y += 4;
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...textColor);
  doc.text(format(createdDate, 'd MMM yyyy'), col2X, col2Y);
  col2Y += 8;

  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(...mutedColor);
  doc.text('Quote Number', col2X, col2Y);
  col2Y += 4;
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...textColor);
  doc.text(quote.quoteNumber, col2X, col2Y);
  col2Y += 8;

  if (quote.reference) {
    doc.setFontSize(8);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...mutedColor);
    doc.text('Reference', col2X, col2Y);
    col2Y += 4;
    doc.setFontSize(9);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...textColor);
    const refLines = doc.splitTextToSize(quote.reference, 55);
    doc.text(refLines, col2X, col2Y);
    col2Y += refLines.length * 4.5 + 3;
  }

  if (project.abn) {
    doc.setFontSize(8);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...mutedColor);
    doc.text('ABN', col2X, col2Y);
    col2Y += 4;
    doc.setFontSize(9);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...textColor);
    doc.text(project.abn, col2X, col2Y);
    col2Y += 4;
  }

  // Column 3: Business contact details — right-aligned to the right margin
  const col3RightX = pageWidth - margin;
  const col3MaxW = logoRenderW + 10;
  let col3Y = infoStartY;
  if (project.tradeBusinessName) {
    doc.setFontSize(9);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...textColor);
    doc.text(project.tradeBusinessName, col3RightX, col3Y, { align: 'right' });
    col3Y += 5;
  }
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(...mutedColor);
  if (project.tradeAddress) {
    const addrLines = doc.splitTextToSize(project.tradeAddress, col3MaxW);
    addrLines.forEach((line: string) => {
      doc.text(line, col3RightX, col3Y, { align: 'right' });
      col3Y += 4.2;
    });
  }
  if (project.tradePhone) {
    doc.text(`Ph: ${project.tradePhone}`, col3RightX, col3Y, { align: 'right' });
    col3Y += 4.2;
  }
  if (project.tradeWebsite) {
    doc.text(project.tradeWebsite, col3RightX, col3Y, { align: 'right' });
    col3Y += 4.2;
  }

  yPos = Math.max(col1Y, col2Y, col3Y) + 8;

  // Horizontal line
  doc.setDrawColor(...lineColor);
  doc.setLineWidth(0.5);
  doc.line(margin, yPos, pageWidth - margin, yPos);

  yPos += 10;

  // Combine base items into one table — exclude variation duplicates
  type PdfItem = { description: string; details?: string; quantity: number; unitPrice: number; gst: string; amount: number };
  const allItems: PdfItem[] = [];

  // Build approved-variation cost set first so both scope and line-item filters can use it
  const approvedChangesEarly = changeRequests.filter(cr => cr.status === 'approved');
  const approvedChangeCosts = new Set(approvedChangesEarly.map(cr => cr.costImpact));

  const includedItems = scopeItems.filter(item => item.category === 'included' && !isVariationItem(item.title) && !approvedChangeCosts.has(item.cost ?? -1));
  includedItems.forEach(item => {
    allItems.push({
      description: item.title,
      details: item.description,
      quantity: 1,
      unitPrice: item.cost || 0,
      gst: '10%',
      amount: item.cost || 0
    });
  });

  // Custom (non-variation) quote line items — also exclude items whose cost matches an approved variation
  const baseQuoteLineItems = quoteLineItems.filter(item => !item.isVariation && !approvedChangeCosts.has(item.cost));
  const variationLineItems = quoteLineItems.filter(item => item.isVariation);
  baseQuoteLineItems.forEach(item => {
    allItems.push({
      description: item.title,
      details: item.description,
      quantity: 1,
      unitPrice: item.cost || 0,
      gst: '10%',
      amount: item.cost || 0
    });
  });

  // Main items table
  if (allItems.length > 0) {
    const tableData = allItems.map(item => {
      let descriptionText = item.description;
      if (item.details) {
        descriptionText += `\n${stripHtml(item.details)}`;
      }
      return [
        descriptionText,
        item.quantity.toFixed(2),
        item.unitPrice.toLocaleString('en-AU', { minimumFractionDigits: 2 }),
        item.gst,
        item.amount.toLocaleString('en-AU', { minimumFractionDigits: 2 })
      ];
    });

    autoTable(doc, {
      startY: yPos,
      head: [['Description', 'Quantity', 'Unit Price', 'GST', 'Amount AUD']],
      body: tableData,
      margin: { left: margin, right: margin },
      headStyles: {
        fillColor: [255, 255, 255],
        textColor: textColor,
        fontStyle: 'bold',
        fontSize: 9,
        cellPadding: 4,
      },
      bodyStyles: {
        fontSize: 9,
        textColor: textColor,
        cellPadding: 4,
      },
      columnStyles: {
        0: { cellWidth: 'auto' },
        1: { cellWidth: 22, halign: 'right' },
        2: { cellWidth: 28, halign: 'right' },
        3: { cellWidth: 18, halign: 'right' },
        4: { cellWidth: 30, halign: 'right' },
      },
      didDrawPage: (data) => {
        // Draw header underline
        doc.setDrawColor(...lineColor);
        doc.setLineWidth(0.5);
        const headerY = data.table.head?.[0]?.cells?.[0]?.y ?? 0;
        if (headerY > 0) {
          doc.line(margin, headerY + 8, pageWidth - margin, headerY + 8);
        }
      },
      didParseCell: (data) => {
        // Add underline under header row
        if (data.section === 'head') {
          data.cell.styles.lineWidth = { bottom: 0.5 };
          data.cell.styles.lineColor = lineColor;
        }
      },
    });

    yPos = (doc as any).lastAutoTable.finalY + 5;
  }

  // Approved Variations section
  const approvedChanges = changeRequests.filter(cr => cr.status === 'approved');
  if (approvedChanges.length > 0 || variationLineItems.length > 0) {
    if (yPos > 230) {
      doc.addPage();
      yPos = 20;
    }

    yPos += 10;
    doc.setTextColor(34, 197, 94); // green-500 approximation
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.text('Approved Variations', margin, yPos);
    yPos += 6;

    const variationData = [
      ...approvedChanges.map(cr => {
        const desc = cr.title;
        const details = cr.description || '';
        const displayDesc = details ? `${desc}\n${details}` : desc;
        const amount = cr.costImpact;
        return [
          displayDesc,
          '1.00',
          amount.toLocaleString('en-AU', { minimumFractionDigits: 2 }),
          '10%',
          amount.toLocaleString('en-AU', { minimumFractionDigits: 2 }),
        ];
      }),
      ...variationLineItems.map(item => {
        const desc = item.title;
        const details = stripHtml(item.description || '');
        const displayDesc = details ? `${desc}\n${details}` : desc;
        const amount = item.cost || 0;
        return [
          displayDesc,
          '1.00',
          amount.toLocaleString('en-AU', { minimumFractionDigits: 2 }),
          '10%',
          amount.toLocaleString('en-AU', { minimumFractionDigits: 2 }),
        ];
      }),
    ];

    autoTable(doc, {
      startY: yPos,
      head: [['Description', 'Quantity', 'Unit Price', 'GST', 'Amount AUD']],
      body: variationData,
      margin: { left: margin, right: margin },
      headStyles: {
        fillColor: [240, 253, 244], // green-50
        textColor: [22, 163, 74],   // green-600
        fontStyle: 'bold',
        fontSize: 9,
        cellPadding: 4,
      },
      bodyStyles: {
        fontSize: 9,
        textColor: [33, 33, 33],
        cellPadding: 4,
      },
      columnStyles: {
        0: { cellWidth: 'auto' },
        1: { cellWidth: 22, halign: 'right' },
        2: { cellWidth: 28, halign: 'right' },
        3: { cellWidth: 18, halign: 'right' },
        4: { cellWidth: 30, halign: 'right' },
      },
    });

    yPos = (doc as any).lastAutoTable.finalY + 5;
  }

  // Exclusions section
  const excludedItems = scopeItems.filter(item => item.category === 'excluded');
  if (excludedItems.length > 0) {
    if (yPos > 240) {
      doc.addPage();
      yPos = 20;
    }

    yPos += 10;
    doc.setTextColor(...textColor);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.text('Exclusions', margin, yPos);
    yPos += 7;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...mutedColor);

    excludedItems.forEach(item => {
      if (yPos > 270) {
        doc.addPage();
        yPos = 20;
      }
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(...textColor);
      doc.text(`• ${item.title}`, margin, yPos);
      if (item.description) {
        yPos += 4;
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(...mutedColor);
        const lines = doc.splitTextToSize(stripHtml(item.description), pageWidth - margin * 2 - 5);
        doc.text(lines, margin + 5, yPos);
        yPos += lines.length * 4;
      }
      yPos += 5;
    });
  }

  // Assumptions section
  const assumptionItems = scopeItems.filter(item => item.category === 'assumption');
  if (assumptionItems.length > 0) {
    if (yPos > 240) {
      doc.addPage();
      yPos = 20;
    }

    yPos += 5;
    doc.setTextColor(...textColor);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.text('Assumptions', margin, yPos);
    yPos += 7;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);

    assumptionItems.forEach(item => {
      if (yPos > 270) {
        doc.addPage();
        yPos = 20;
      }
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(...textColor);
      doc.text(`• ${item.title}`, margin, yPos);
      if (item.description) {
        yPos += 4;
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(...mutedColor);
        const lines = doc.splitTextToSize(stripHtml(item.description), pageWidth - margin * 2 - 5);
        doc.text(lines, margin + 5, yPos);
        yPos += lines.length * 4;
      }
      yPos += 5;
    });
  }

  // Totals Section - Right aligned
  if (yPos > 220) {
    doc.addPage();
    yPos = 20;
  }

  yPos += 15;
  const totalsX = pageWidth - margin - 60;
  const totalsValueX = pageWidth - margin;

  // Live totals from current items (avoids stale stored values)
  const pdfBaseCost = allItems.reduce((sum, i) => sum + i.amount, 0);
  const pdfVariationCost = approvedChanges.reduce((sum, cr) => sum + cr.costImpact, 0);
  const pdfSubtotal = pdfBaseCost + pdfVariationCost;
  const pdfTaxRate = quote.taxRate ?? 10;
  const pdfTaxAmount = pdfSubtotal * (pdfTaxRate / 100);
  const pdfTotal = pdfSubtotal + pdfTaxAmount;

  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(...mutedColor);
  doc.text('Subtotal', totalsX, yPos, { align: 'right' });
  doc.setTextColor(...textColor);
  doc.text(`$${pdfSubtotal.toLocaleString('en-AU', { minimumFractionDigits: 2 })}`, totalsValueX, yPos, { align: 'right' });

  yPos += 7;
  doc.setTextColor(...mutedColor);
  doc.text(`TOTAL GST ${pdfTaxRate}%`, totalsX, yPos, { align: 'right' });
  doc.setTextColor(...textColor);
  doc.text(`$${pdfTaxAmount.toLocaleString('en-AU', { minimumFractionDigits: 2 })}`, totalsValueX, yPos, { align: 'right' });

  yPos += 9;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(...textColor);
  doc.text('TOTAL AUD', totalsX, yPos, { align: 'right' });
  doc.text(`$${pdfTotal.toLocaleString('en-AU', { minimumFractionDigits: 2 })}`, totalsValueX, yPos, { align: 'right' });

  // Notes
  if (quote.notes) {
    yPos += 20;
    if (yPos > 240) {
      doc.addPage();
      yPos = 20;
    }

    doc.setTextColor(...textColor);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.text('Notes', margin, yPos);
    yPos += 6;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...mutedColor);
    const notesLines = doc.splitTextToSize(stripHtml(quote.notes), pageWidth - margin * 2);
    doc.text(notesLines, margin, yPos);
    yPos += notesLines.length * 4 + 5;
  }

  // Terms & Conditions
  if (quote.terms) {
    yPos += 5;
    if (yPos > 220) {
      doc.addPage();
      yPos = 20;
    }

    doc.setTextColor(...textColor);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.text('Terms & Conditions', margin, yPos);
    yPos += 6;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...mutedColor);
    const termsLines = doc.splitTextToSize(stripHtml(quote.terms), pageWidth - margin * 2);
    doc.text(termsLines, margin, yPos);
    yPos += termsLines.length * 4;
  }

  // Footer with ABN
  const pageHeight = doc.internal.pageSize.getHeight();
  if (project.abn || project.registeredAddress) {
    doc.setFontSize(8);
    doc.setTextColor(...mutedColor);
    doc.setFont('helvetica', 'normal');
    let footerText = '';
    if (project.abn) {
      footerText += `ABN: ${project.abn}`;
    }
    if (project.registeredAddress) {
      footerText += footerText ? `. Registered Office: ${project.registeredAddress}` : `Registered Office: ${project.registeredAddress}`;
    }
    doc.text(footerText, pageWidth / 2, pageHeight - 10, { align: 'center' });
  }

  return doc;
}

export async function downloadQuotePDF(
  quote: Quote,
  project: ProjectInfo,
  scopeItems: ScopeItem[],
  changeRequests: ChangeRequest[] = [],
  quoteLineItems: QuoteLineItem[] = [],
  logoUrl?: string
): Promise<void> {
  try {
    let projectWithLogo: ProjectInfo = project;
    if (logoUrl) {
      const loaded = await loadLogoForPDF(logoUrl);
      if (loaded) {
        projectWithLogo = {
          ...project,
          logoBase64: loaded.base64,
          logoNaturalW: loaded.naturalW,
          logoNaturalH: loaded.naturalH,
        };
      }
    }
    const doc = generateQuotePDF(quote, projectWithLogo, scopeItems, changeRequests, quoteLineItems);
    doc.save(`${quote.quoteNumber}.pdf`);
  } catch (error) {
    console.error('Error generating PDF:', error);
    throw error;
  }
}
