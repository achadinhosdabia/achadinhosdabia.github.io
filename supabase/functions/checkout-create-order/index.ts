// Homologação administrativa e reserva pública usam flags independentes.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { lookupCheckoutZip, normalizePlace, readCheckoutJson, sha256 } from '../_shared/checkout-input.ts';

const allowedOrigins = new Set([
  'https://achadinhosdabia.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
]);
const headersFor = (req: Request) => ({
  'Access-Control-Allow-Origin': allowedOrigins.has(req.headers.get('origin') || '')
    ? req.headers.get('origin')! : 'https://achadinhosdabia.github.io',
  'Vary': 'Origin',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
});
const respond = (req: Request, status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: headersFor(req) });
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
const normalize = (v: unknown) => String(v ?? '').trim().toLocaleLowerCase('pt-BR');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cpfValid = (value: unknown) => {
  const cpf = digits(value);
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  for (let size = 9; size <= 10; size++) {
    let sum = 0;
    for (let i = 0; i < size; i++) sum += Number(cpf[i]) * (size + 1 - i);
    if ((sum * 10) % 11 % 10 !== Number(cpf[size])) return false;
  }
  return true;
};
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: headersFor(req) });
  if (req.method !== 'POST') return respond(req, 405, { error: 'Método não permitido.' });
  const origin = req.headers.get('origin');
  if (!origin || !allowedOrigins.has(origin))
    return respond(req, 403, { error: 'Origem não autorizada.' });
  const publicEnabled = Deno.env.get('PUBLIC_CHECKOUT_ENABLED') === 'true';
  const adminEnabled = Deno.env.get('CHECKOUT_ORDER_CREATION_ENABLED') === 'true';
  if (!publicEnabled && !adminEnabled)
    return respond(req, 503, { error: 'Criação de pedidos indisponível.' });
  let body;
  try {
    body = await readCheckoutJson(req);
  } catch {
    return respond(req, 400, { error: 'Requisição de checkout inválida.' });
  }
  const publicOrder = body?.mode === 'public_order';
  if (publicOrder ? !publicEnabled : !adminEnabled)
    return respond(req, 503, { error: 'Criação de pedidos indisponível.' });

  let replay: (() => Promise<Response | null>) | undefined;
  try {
    const requestKey = body?.request_key;
    if (typeof requestKey !== 'string' || !uuid.test(requestKey))
      return respond(req, 400, { error: 'Identificador único da compra obrigatório.' });
    const items = body?.items;
    const customer = body?.customer;
    const address = body?.address;
    const shipping = body?.shipping;
    if (!Array.isArray(items) || items.length < 1 || items.length > 30 ||
        items.some((x: { product_id?: unknown; quantity?: unknown }) =>
          typeof x?.product_id !== 'string' || !uuid.test(x.product_id) ||
          !Number.isSafeInteger(x.quantity) || Number(x.quantity) < 1 || Number(x.quantity) > 100))
      return respond(req, 400, { error: 'Itens inválidos.' });
    const grouped = new Map<string, number>();
    for (const x of items) {
      const id = x.product_id.toLowerCase();
      grouped.set(id, (grouped.get(id) || 0) + x.quantity);
    }
    if ([...grouped.values()].some((qty) => qty > 100) ||
        [...grouped.values()].reduce((a, b) => a + b, 0) > 100)
      return respond(req, 400, { error: 'Quantidade excedida.' });
    if (!customer || typeof customer.name !== 'string' || customer.name.trim().length < 3 ||
        typeof customer.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email) ||
        digits(customer.phone).length < 10 || !cpfValid(customer.cpf))
      return respond(req, 400, { error: 'Dados do cliente inválidos.' });
    if (!address || digits(address.zip).length !== 8 ||
        String(address.street ?? '').trim().length < 2 ||
        String(address.number ?? '').trim().length < 1 ||
        String(address.neighborhood ?? '').trim().length < 2 ||
        String(address.city ?? '').trim().length < 2 ||
        !/^[A-Z]{2}$/.test(String(address.state ?? '').toUpperCase()))
      return respond(req, 400, { error: 'Endereço incompleto.' });
    if (!shipping || !String(shipping.company ?? '').trim() || !String(shipping.service ?? '').trim())
      return respond(req, 400, { error: 'Modalidade de entrega não selecionada.' });
    const mode = shipping.mode === undefined ? 'quote' : shipping.mode;
    if (!['quote','arrange'].includes(mode))
      return respond(req, 400, { error: 'Modalidade de entrega inválida.' });
    const manualChoices: Record<string,{company:string;service:string;price:number}> = {
      arrange:{company:'A combinar',service:'Entrega a combinar',price:0},
    };
    const manual = mode !== 'quote';
    if (manual && (shipping.company !== manualChoices[mode].company ||
                   shipping.service !== manualChoices[mode].service))
      return respond(req, 400, { error: 'Modalidade de entrega divergente.' });
    if (!(publicOrder ? ['pix_whatsapp'] : ['mercado_pago', 'pix_whatsapp']).includes(body.payment_method))
      return respond(req, 400, { error: 'Pagamento inválido.' });

    const url = Deno.env.get('SUPABASE_URL');
    const anon = Deno.env.get('SUPABASE_ANON_KEY');
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const secret = Deno.env.get('CHECKOUT_INTERNAL_SECRET') || '';
    if (!url || !anon || !service || secret.length < 32)
      return respond(req, 503, { error: 'Checkout não configurado.' });
    const db = createClient(url, service, { auth: { persistSession: false } });
    const normalizedItems = [...grouped].map(([product_id, quantity]) => ({ product_id, quantity }));
    if (publicOrder) normalizedItems.sort((a, b) => a.product_id.localeCompare(b.product_id));
    const customerData = {
      name: customer.name.trim(), email: customer.email.trim().toLowerCase(),
      phone: digits(customer.phone), cpf: digits(customer.cpf),
    };
    const addressData = {
      zip: digits(address.zip), street: String(address.street).trim(),
      number: String(address.number).trim(), complement: String(address.complement ?? '').trim(),
      neighborhood: String(address.neighborhood).trim(),
      city: String(address.city).trim(), state: String(address.state).toUpperCase(),
    };
    const publicResponse = (data: { status?: string } | null, successStatus: number) => {
      if (!data) return null;
      if (data.status === 'conflict')
        return respond(req, 409, { error: 'Esta tentativa já foi usada com outros dados.' });
      if (data.status === 'limited')
        return respond(req, 429, { error: 'Limite de reservas atingido. Tente mais tarde.' });
      if (data.status === 'challenge_used')
        return respond(req, 403, { error: 'Refaça a verificação de segurança.' });
      return respond(req, successStatus, { mode: 'public_order', order: data });
    };
    let publicIdentity;
    let challengeHash;
    const expectedSubtotal = body.expected_subtotal;
    const expectedShipping = body.expected_shipping;
    if (publicOrder) {
      if (normalizedItems.reduce((total, item) => total + item.quantity, 0) > 5)
        return respond(req, 400, { error: 'O checkout aceita até 5 unidades por pedido.' });
      const fieldLimits = {
        name: 120, email: 254, phone: 13, street: 200, number: 30,
        complement: 120, neighborhood: 120, city: 120,
      };
      const fields = { ...customerData, ...addressData };
      if (Object.entries(fieldLimits).some(([key, max]) => fields[key as keyof typeof fields].length > max) ||
          Object.keys(addressData).some((key) => key !== 'zip' &&
            address[key] != null && typeof address[key] !== 'string') ||
          ![expectedSubtotal, expectedShipping].every((value) =>
            typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000000))
        return respond(req, 400, { error: 'Confira os dados e o total da compra.' });
      publicIdentity = {
        p_request_key: requestKey,
        p_payload_hash: await sha256(JSON.stringify([customerData, normalizedItems, addressData,
          mode, normalize(shipping.company), normalize(shipping.service), expectedSubtotal, expectedShipping])),
      };
      const identity = publicIdentity;
      replay = async () => {
        const { data, error } = await db.rpc('submit_public_checkout', identity);
        if (error) throw new Error('Falha ao consultar a tentativa de compra.');
        return publicResponse(data, 200);
      };
      const saved = await replay();
      if (saved) return saved;

      const turnstileSecret = Deno.env.get('PUBLIC_CHECKOUT_TURNSTILE_SECRET');
      if (!turnstileSecret) return respond(req, 503, { error: 'Checkout não configurado.' });
      const token = body.challenge_token;
      if (typeof token !== 'string' || token.length < 1 || token.length > 2048)
        return respond(req, 400, { error: 'Conclua a verificação de segurança.' });
      const verification = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: turnstileSecret, response: token }),
        signal: AbortSignal.timeout(8000),
      });
      if (!verification.ok) throw new Error('Verificação de segurança indisponível.');
      const result = await verification.json();
      if (result.success !== true || result.action !== 'public_checkout' ||
          result.hostname !== new URL(origin).hostname)
        return await replay() ?? respond(req, 403, { error: 'Refaça a verificação de segurança.' });
      challengeHash = await sha256(token);
    } else {
      const token = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') || '')?.[1];
      if (!token) return respond(req, 401, { error: 'Faça login como administrador para testar.' });
      const userClient = createClient(url, anon, {
        global: { headers: { Authorization: 'Bearer ' + token } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: authData, error: authError } = await userClient.auth.getUser(token);
      if (authError || !authData.user)
        return respond(req, 401, { error: 'Sessão inválida ou expirada.' });
      const { data: admin, error: adminError } = await userClient
        .from('admins').select('user_id').eq('user_id', authData.user.id).maybeSingle();
      if (adminError || !admin)
        return respond(req, 403, { error: 'Somente administradores podem criar pedidos de teste.' });
    }

    if (mode === 'arrange' || publicOrder) {
      const place = await lookupCheckoutZip(addressData.zip);
      if (mode === 'arrange' && (normalizePlace(place?.city) !== 'sorocaba' || place?.state !== 'SP'))
        return respond(req, 400, { error: 'Frete a combinar disponível somente para CEP de Sorocaba/SP.' });
      if (!place || normalizePlace(place.city) !== normalizePlace(addressData.city) || place.state !== addressData.state)
        return respond(req, 400, { error: 'A cidade e a UF devem corresponder ao CEP informado.' });
    }

    const invoke = async (name: string, payload: unknown) => {
      const res = await fetch(url + '/functions/v1/' + name, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: anon,
          Authorization: 'Bearer ' + anon,
          ...(name === 'quote-shipping' ? { 'x-checkout-internal-secret': secret } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      if (publicOrder && res.status === 409) return null;
      if (!res.ok) throw new Error('Falha na validação interna: ' + name);
      return res.json();
    };
    const [catalog, freight] = manual
      ? [await invoke('checkout-preview', { items: normalizedItems }), null]
      : await Promise.all([
          invoke('checkout-preview', { items: normalizedItems }),
          invoke('quote-shipping', { items: normalizedItems, destination_zip: digits(address.zip) }),
        ]);
    if (catalog?.mode !== 'preview_only' || !Array.isArray(catalog.items) ||
        catalog.items.length !== normalizedItems.length || (!manual && !Array.isArray(freight?.quotes)))
      return await replay?.() ?? respond(req, 409, { error: 'Produtos ou frete indisponíveis.' });
    const selected = manual
      ? manualChoices[mode]
      : freight.quotes.find((q: { company?: unknown; service?: unknown }) =>
          normalize(q.company) === normalize(shipping.company) &&
          normalize(q.service) === normalize(shipping.service));
    const price = Number(selected?.price);
    if (!selected || !Number.isFinite(price) || price < 0)
      return await replay?.() ?? respond(req, 409, { error: 'Frete alterado ou indisponível. Refaça a cotação.' });

    const verifiedShipping = {
      ...addressData,
      company: selected.company, service: selected.service,
      validated_price: Math.round(price * 100) / 100,
    };
    if (publicIdentity) {
      if (catalog.subtotal !== expectedSubtotal || verifiedShipping.validated_price !== expectedShipping)
        return await replay?.() ?? respond(req, 409, { error: 'Os valores mudaram. Confira o carrinho e o frete novamente.' });
      const { data, error } = await db.rpc('submit_public_checkout', {
        ...publicIdentity, p_customer: customerData, p_items: normalizedItems,
        p_shipping: verifiedShipping, p_subtotal: catalog.subtotal, p_challenge_hash: challengeHash,
      });
      if (error) {
        console.error('Falha na reserva pública', { code: error.code });
        return respond(req, error.code === 'P0001' ? 409 : 503, {
          error: 'Não foi possível reservar o estoque. Confira o carrinho e tente novamente.',
        });
      }
      return publicResponse(data, 201) ?? respond(req, 503, { error: 'Pedido não confirmado.' });
    }

    // O RPC relê preços, trava produtos e reserva estoque atomicamente.
    // Não aceitar preços ou total fornecidos pelo navegador.
    const { data, error } = await db.rpc('create_store_order_idempotent', {
      p_request_key: requestKey,
      p_customer: { ...customerData, email: customer.email.trim() },
      p_items: normalizedItems,
      p_shipping: verifiedShipping,
      p_payment_method: body.payment_method,
    });
    if (error) {
      // Registrar o erro real apenas no servidor; nunca expor SQL ou dados pessoais ao navegador.
      console.error('Falha no RPC create_store_order_idempotent', {
        code: error.code,
        message: error.message,
        details: error.details,
        hint: error.hint,
      });
      return respond(req, 409, {
        error: 'Não foi possível reservar o estoque e criar o pedido. Confira o carrinho.',
        diagnostic_code: error.code || 'RPC_UNKNOWN',
      });
    }
    return respond(req, 201, { mode: 'sandbox_order', order: data,
      message: 'Pedido registrado sem iniciar cobrança ou compra de frete.' });
  } catch (err) {
    const saved = await replay?.().catch(() => null);
    if (saved) return saved;
    console.error('Falha de checkout', err instanceof Error ? err.message : 'erro desconhecido');
    return respond(req, 503, { error: 'Não foi possível finalizar o pedido neste momento.' });
  }
});
