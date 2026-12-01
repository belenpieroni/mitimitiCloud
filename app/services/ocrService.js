import api, { API_URL, getAuthToken } from './api';

function getFileInfo(uri) {
  const filename = uri.split('?')[0].split('/').pop() || `ticket-${Date.now()}.jpg`;
  const match = /\.(\w+)$/.exec(filename);
  const ext = (match ? match[1] : 'jpg').toLowerCase();
  const type =
    ext === 'pdf' ? 'application/pdf'
    : ext === 'png' ? 'image/png'
    : ext === 'webp' ? 'image/webp'
    : 'image/jpeg';
  return { filename, type };
}

// ─── Flujo en AWS: S3 + Textract ──────────────────────────────────────────────
// 1. El backend genera una URL prefirmada de S3.
// 2. La app sube la foto directo a S3 (no pasa por la API).
// 3. El backend le pide a Textract (AnalyzeExpense) que lea el ticket desde S3.
async function scanWithTextract(imageUri, contentType) {
  const fileBlob = await (await fetch(imageUri)).blob();

  const { uploadUrl, key } = await api.post('/vivienda/tickets/upload-uri', {
    contentType,
    fileSize: fileBlob.size,
  });

  const putResponse = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: fileBlob,
  });
  if (!putResponse.ok) {
    throw new Error(`No se pudo subir el ticket a S3 (${putResponse.status})`);
  }

  const { total } = await api.post('/vivienda/tickets/analizar', { key });

  return {
    amount: typeof total === 'number' ? total : null,
    text: '',
    // La key de S3 no es una URL que la app pueda mostrar: la pantalla usa la foto local.
    ticketUrl: null,
    ticketKey: key,
  };
}

// ─── Flujo anterior: subida al backend y OCR local ────────────────────────────
// Se mantiene solo para PDFs, que la URL prefirmada de S3 no acepta.
async function scanWithLegacyOcr(imageUri, type) {
  const { filename } = getFileInfo(imageUri);
  const formData = new FormData();
  formData.append('file', { uri: imageUri, name: filename, type });

  const token = getAuthToken();
  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  const response = await fetch(`${API_URL}/api/uploads/scan`, {
    method: 'POST',
    headers,
    body: formData,
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    throw new Error(errBody.error || `Error del servidor: ${response.status}`);
  }

  const result = await response.json();
  if (!result.ok) {
    throw new Error(result.error || 'Error desconocido en el OCR');
  }

  return {
    amount: result.data.amount,
    text: result.data.text || '',
    ticketUrl: result.data.url,
  };
}

export const scanTicket = async (imageUri) => {
  const { type } = getFileInfo(imageUri);
  try {
    if (type === 'application/pdf') {
      return await scanWithLegacyOcr(imageUri, type);
    }
    return await scanWithTextract(imageUri, type);
  } catch (error) {
    console.error('Error escaneando ticket:', error);
    throw error;
  }
};

export const extractAmountFromTicket = async (imageUri) => {
  const { amount } = await scanTicket(imageUri);
  return amount;
};
