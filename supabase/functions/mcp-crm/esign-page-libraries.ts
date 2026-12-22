// The PDF libraries behind esign-page.ts. They are large and most connector calls never
// open a PDF, so each is imported on first use, never when the function starts.
// Free of the Deno global: the tests run this same wiring.

import { createPdfTools, type PdfTools } from '../esign-finalize-envelope/lib/pdf.ts';
import { MAX_PIXELS, type PageLibraries } from './esign-page.ts';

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
        const page = document.getPage(0);
        // This library's own reading of the size decides what it allocates, and a client's
        // file can make it differ from the one the caller checked.
        const { originalWidth, originalHeight } = page.getOriginalSize();
        const pixels = originalWidth * scale * (originalHeight * scale);
        if (!(originalWidth > 0 && originalHeight > 0 && pixels <= MAX_PIXELS)) throw new Error('page is too large to draw, or has no size');
        return await page.render({ scale, render: 'bitmap', renderFormFields: true });
      } finally {
        document.destroy();
      }
    } finally {
      library.destroy();
    }
  },
};
