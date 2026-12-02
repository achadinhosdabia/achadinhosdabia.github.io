export async function readCheckoutJson(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Corpo da requisição ausente.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) {
        await reader.cancel();
        throw new Error('Requisição grande demais.');
      }
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

export const normalizePlace = (value: unknown) =>
  String(value ?? '').trim().toLocaleLowerCase('pt-BR').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

export async function lookupCheckoutZip(zip: string) {
  const response = await fetch('https://viacep.com.br/ws/' + zip + '/json/', {
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Não foi possível consultar o CEP.');
  const data = await response.json();
  if (data?.erro || typeof data?.localidade !== 'string' || !/^[A-Z]{2}$/.test(data.uf)) return null;
  return { city: data.localidade as string, state: data.uf as string };
}

export async function sha256(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
