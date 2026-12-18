export async function extractTextFromFile(file) {
  const name = (file?.name || '').toLowerCase();
  const buf = await file.arrayBuffer();

  if (name.endsWith('.docx')) {
    const mammoth = (await import('mammoth')).default;
    const res = await mammoth.extractRawText({ arrayBuffer: buf });
    return res?.value || '';
  }

  if (name.endsWith('.pdf')) {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdfWorker = (await import('pdfjs-dist/legacy/build/pdf.worker.mjs?url')).default;
    pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;

    const loadingTask = pdfjs.getDocument({ data: buf });
    const pdf = await loadingTask.promise;
    const parts = [];
    for (let i = 1; i <= pdf.numPages; i += 1) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const strings = content.items.map(it => it.str).filter(Boolean);
      parts.push(strings.join(' '));
    }
    return parts.join('\n\n');
  }

  // Fallback: treat as text
  return new TextDecoder('utf-8').decode(buf);
}

