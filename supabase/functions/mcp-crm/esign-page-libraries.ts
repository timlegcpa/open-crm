// The PDF libraries behind esign-page.ts. They are large and most connector calls never
// open a PDF, so each is imported on first use, never when the function starts.
// Free of the Deno global: the tests run this same wiring.

import { createPdfTools, type PdfTools } from '../esign-finalize-envelope/lib/pdf.ts';
import type { PageLibraries } from './esign-page.ts';

const pdfLib = () => import('pdf-lib');

/** pdf.ts's page count and assembly, loading pdf-lib when one is asked for. */
export const lazyPdfTools: Pick<PdfTools, 'pageCount' | 'assemblePdf'> = {
  pageCount: async (bytes) => createPdfTools({ pdfLib: await pdfLib() }).pageCount(bytes),
  assemblePdf: async (plan, sources) => createPdfTools({ pdfLib: await pdfLib() }).assemblePdf(plan, sources),
};

export const pageLibraries: PageLibraries = {
  pdfLib,

  async openText(bytes) {
    const { getDocumentProxy } = await import('unpdf');
    return await getDocumentProxy(bytes);
  },

  async draw(bytes, scale) {
    // '/inline' carries the WebAssembly inside the module: an edge function has no file
    // beside it to load one from.
    const { PDFiumLibrary } = await import('@hyzyla/pdfium/inline');
    const library = await PDFiumLibrary.init({ disableBase64Warning: true });
    try {
      const document = await library.loadDocument(bytes);
      try {
        return await document.getPage(0).render({ scale, render: 'bitmap', renderFormFields: true });
      } finally {
        document.destroy();
      }
    } finally {
      library.destroy();
    }
  },
};
