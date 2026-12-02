// Prévia e confirmação de reservas conforme a configuração da loja.
(() => {
  const dialog=document.getElementById('checkout-dialog');
  const form=document.getElementById('checkout-form');
  if(!dialog||!form)return;
  const field=name=>form.elements.namedItem(name);
  const message=document.getElementById('checkout-message');
  const zip=field('shipping_zip');
  let lastZip='',requestId=0,checkoutSnapshot=null,validationRequest=0,reviewedTotals=null;
  // Uma chave por tentativa lógica de compra; não muda em reenvios do mesmo checkout.
  let checkoutRequestKey=null;
  const setMessage=(text)=>{message.textContent=text;};
  const digits=value=>String(value||'').replace(/\D/g,'');
  const shippingMode=shipping=>shipping?.mode==='arrange'?'arrange':'quote';
  const deliveryText=()=> 'Frete a combinar (não incluído no pagamento)';
  const clearAddress=()=>{
    for(const name of ['shipping_street','shipping_neighborhood','shipping_city','shipping_state'])field(name).value='';
  };
  async function lookupZip(){
    const cep=digits(zip.value);
    const current=++requestId;
    if(cep.length!==8){
      lastZip='';
      if(cep.length) setMessage('Digite um CEP válido com 8 números.');
      return;
    }
    if(cep===lastZip)return;
    lastZip=cep;
    setMessage('Consultando endereço pelo CEP…');
    try{
      const response=await fetch('https://viacep.com.br/ws/'+encodeURIComponent(cep)+'/json/',{headers:{Accept:'application/json'}});
      if(!response.ok)throw new Error('Consulta indisponível');
      const data=await response.json();
      if(current!==requestId||digits(zip.value)!==cep)return;
      if(data.erro){clearAddress();setMessage('CEP não encontrado. Confira o número ou preencha o endereço manualmente.');return;}
      field('shipping_street').value=data.logradouro||'';
      field('shipping_neighborhood').value=data.bairro||'';
      field('shipping_city').value=data.localidade||'';
      field('shipping_state').value=data.uf||'';
      setMessage('Endereço localizado. Confira os dados e informe o número e o complemento, se houver.');
      field('shipping_number').focus();
    }catch(error){
      if(current!==requestId)return;
      setMessage('Não foi possível consultar o CEP agora. Você pode preencher o endereço manualmente.');
    }
  }
  zip.addEventListener('input',()=>{
    const clean=digits(zip.value).slice(0,8);
    zip.value=clean.length>5?clean.slice(0,5)+'-'+clean.slice(5):clean;
    ++requestId;
    lastZip='';
    clearAddress();
    if(clean.length===8)lookupZip();
  });
  zip.addEventListener('blur',lookupZip);
  const closeButton=document.getElementById('checkout-close');
  closeButton.addEventListener('click',()=>dialog.close());
  window.openCheckoutPreview=({items,shipping,destinationZip})=>{
    if(publicSubmitting||!items?.length||!shipping||!/^\d{8}$/.test(destinationZip))return;
    checkoutSnapshot={items:items.map(item=>({...item})),shipping:{...shipping},destinationZip};
    checkoutRequestKey=crypto.randomUUID();
    reviewedTotals=null;
    publicOrderLink?.remove();
    publicOrderLink=null;
    syncPublicSubmit();
    zip.value=destinationZip.slice(0,5)+'-'+destinationZip.slice(5);
    lastZip='';
    clearAddress();
    document.getElementById('cart-dialog').close();
    dialog.showModal();
    lookupZip();
    renderReview();
    validateServerPreview();
  };
  async function validateServerPreview(){
    const current=++validationRequest;
    const box=document.getElementById('checkout-review');
    if(!checkoutSnapshot||!box)return;
    const items=checkoutSnapshot.items.map(x=>({product_id:x.id,quantity:x.qty}));
    if(typeof db==='undefined'||!db||items.some(x=>!/^[-0-9a-f]{36}$/i.test(x.product_id))){
      box.dataset.validation='unavailable';
      setMessage('Não foi possível validar os produtos no servidor. Nenhum pedido será criado.');
      return;
    }
    box.dataset.validation='checking';
    setMessage('Conferindo produtos e preços no Supabase…');
    try{
      const {data,error}=await db.functions.invoke('checkout-preview',{body:{items}});
      if(current!==validationRequest)return;
      if(error||data?.mode!=='preview_only'||!Array.isArray(data.items)||data.items.length!==items.length){
        throw new Error(data?.error||'Falha na validação do catálogo');
      }
      const shipping=Number(checkoutSnapshot.shipping.price);
      if(!Number.isFinite(shipping)||shipping<0)throw new Error('Frete inválido');
      const list=box.querySelector('ul');
      if(list){
        list.replaceChildren();
        for(const item of data.items){
          const li=document.createElement('li');
          li.textContent=item.quantity+' × '+item.name+' — '+money(item.line_total);
          list.appendChild(li);
        }
      }
      const total=box.querySelector('p');
      if(total)total.textContent='Subtotal conferido: '+money(data.subtotal)+' | Frete estimado: '+money(shipping)+' | Total estimado: '+money(Number(data.subtotal)+shipping);
      const note=box.querySelector('small');
      if(shippingMode(checkoutSnapshot.shipping)==='arrange'){
        if(shipping!==0)throw new Error('Valor de entrega a combinar inválido.');
        if(total)total.textContent='Subtotal conferido: '+money(data.subtotal)+' | '+deliveryText(checkoutSnapshot.shipping)+' | Total dos produtos: '+money(data.subtotal);
        if(note)note.textContent='Produtos conferidos no Supabase. Eventual taxa de entrega será combinada separadamente pelo WhatsApp; não está incluída neste pedido.';
        reviewedTotals={expected_subtotal:Number(data.subtotal),expected_shipping:0};
        syncPublicSubmit();
        box.dataset.validation='ok';
        setMessage('Produtos conferidos. '+deliveryText(checkoutSnapshot.shipping)+'. O pedido ainda será validado pelo servidor.');
        return;
      }
      if(note)note.textContent='Produtos e preços conferidos no Supabase. O frete ainda será validado pelo servidor antes do pedido.';
      box.dataset.validation='products-ok';
      setMessage('Produtos e preços conferidos. Revalidando o frete…');
      const {data:freightData,error:freightError}=await db.functions.invoke('quote-shipping',{
        body:{items,destination_zip:checkoutSnapshot.destinationZip}
      });
      if(current!==validationRequest)return;
      if(freightError||!Array.isArray(freightData?.quotes))throw new Error('Não foi possível revalidar o frete.');
      const normalize=x=>String(x??'').trim().toLocaleLowerCase('pt-BR');
      const choice=checkoutSnapshot.shipping;
      const matching=freightData.quotes.find(q=>
        normalize(q.company)===normalize(choice.company)&&
        normalize(q.service)===normalize(choice.service));
      if(!matching||!Number.isFinite(Number(matching.price))||Number(matching.price)<0)
        throw new Error('A opção de frete selecionada não está mais disponível.');
      const newPrice=Number(matching.price);
      const oldPrice=Number(choice.price);
      const totalPrice=Number(data.subtotal)+newPrice;
      if(total)total.textContent='Subtotal conferido: '+money(data.subtotal)+' | Frete recotado: '+money(newPrice)+' | Total estimado: '+money(totalPrice);
      if(note)note.textContent='Produtos e frete consultados novamente no Supabase. O valor final será confirmado pelo servidor ao criar o pedido.';
      box.dataset.validation='ok';
      if(Math.abs(newPrice-oldPrice)>0.009){
        setMessage('O frete mudou de '+money(oldPrice)+' para '+money(newPrice)+'. Volte ao carrinho e selecione novamente o frete antes de continuar.');
        box.dataset.validation='shipping-changed';
      }else{
        reviewedTotals={expected_subtotal:Number(data.subtotal),expected_shipping:newPrice};
        syncPublicSubmit();
        setMessage(publicCheckout?'Produtos, preços e frete conferidos.':'Produtos, preços e frete conferidos! A finalização da compra ainda está em desenvolvimento.');
      }
    }catch(error){
      if(current!==validationRequest)return;
      box.dataset.validation='failed';
      const note=box.querySelector('small');
      if(note)note.textContent='Não foi possível confirmar os produtos no servidor. Os valores acima são apenas estimativas.';
      setMessage(error?.message || 'Não foi possível validar o carrinho e o frete no Supabase. Tente novamente mais tarde.');
    }
  }
  const money=value=>Number(value).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
  const cpfValid=value=>{
    const cpf=digits(value);
    if(!/^\d{11}$/.test(cpf)||/^(\d)\1{10}$/.test(cpf))return false;
    for(let size=9;size<11;size++){
      let sum=0;
      for(let i=0;i<size;i++)sum+=Number(cpf[i])*(size+1-i);
      const digit=(sum*10)%11%10;
      if(digit!==Number(cpf[size]))return false;
    }
    return true;
  };
  function renderReview(){
    const box=document.getElementById('checkout-review');
    if(!box||!checkoutSnapshot)return;
    const lines=[];
    let subtotal=0;
    for(const item of checkoutSnapshot.items){
      const p=typeof product==='function'?product(item.id):null;
      if(!p||p.active===false||Number(p.stock)<item.qty){box.textContent='Um produto ficou indisponível. Volte ao carrinho e confira.';return;}
      subtotal+=Number(p.price)*item.qty;
      lines.push(item.qty+' × '+p.name+' — '+money(Number(p.price)*item.qty));
    }
    const shipping=Number(checkoutSnapshot.shipping.price);
    box.replaceChildren();
    const heading=document.createElement('strong');heading.textContent='Resumo do pedido (prévia)';
    const list=document.createElement('ul');
    for(const line of lines){const li=document.createElement('li');li.textContent=line;list.appendChild(li);}
    const mode=shippingMode(checkoutSnapshot.shipping);
    const total=document.createElement('p');
    total.textContent=mode==='quote'
      ? 'Subtotal: '+money(subtotal)+' | Frete: '+money(shipping)+' | Total estimado: '+money(subtotal+shipping)
      : 'Produtos: '+money(subtotal)+' | '+deliveryText(checkoutSnapshot.shipping)+' | Total dos produtos: '+money(subtotal);
    const note=document.createElement('small');
    note.textContent=mode==='quote'
      ? 'Valores serão recalculados e validados no servidor antes de criar o pedido.'
      : 'Entrega a confirmar com a loja. Eventual taxa de entrega não está incluída no valor dos produtos.';
    box.append(heading,list,total,note);
  }
  field('customer_cpf').addEventListener('blur',()=>{
    const cpf=field('customer_cpf');
    if(!cpf.value)return;
    cpf.setCustomValidity(cpfValid(cpf.value)?'':'Informe um CPF válido.');
    if(!cpf.validity.valid)cpf.reportValidity();
  });
  field('customer_cpf').addEventListener('input',()=>field('customer_cpf').setCustomValidity(''));
  // A simulação consulta catálogo e frete sem reservar estoque.
  const testButton=document.createElement('button');
  testButton.type='button';
  testButton.className='btn btn-ghost';
  testButton.textContent='Testar dados da compra (sem criar pedido)';
  testButton.style.marginBottom='12px';
  const testNote=document.createElement('small');
  testNote.textContent='Teste opcional: envia os dados preenchidos ao Supabase apenas para validação. Não cria pedido, não reserva estoque e não cobra.';
  testNote.style.display='block';
  testNote.style.marginBottom='12px';
  const submit=form.querySelector('button[type="submit"]');
  const turnstileSiteKey=window.STORE_CONFIG?.publicCheckoutTurnstileSiteKey;
  const publicCheckout=window.STORE_CONFIG?.publicCheckoutEnabled===true &&
    Boolean(turnstileSiteKey);
  let widgetId, challengeToken='', publicSubmitting=false, publicOrderLink=null;
  if(submit&&!publicCheckout){submit.before(testButton);testButton.before(testNote);}
  testButton.addEventListener('click',async()=>{
    if(!checkoutSnapshot){setMessage('Volte ao carrinho e selecione o frete.');return;}
    if(!form.reportValidity())return;
    if(!cpfValid(field('customer_cpf').value)){
      field('customer_cpf').setCustomValidity('Informe um CPF válido.');
      field('customer_cpf').reportValidity();
      return;
    }
    if(document.getElementById('checkout-review')?.dataset.validation!=='ok'){
      setMessage('Aguarde a conferência dos produtos e do frete antes de testar.');
      return;
    }
    const payment=form.querySelector('input[name="payment_method"]:checked')?.value;
    if(!payment){setMessage('Selecione uma forma de pagamento.');return;}
    const items=checkoutSnapshot.items.map(x=>({product_id:x.id,quantity:x.qty}));
    const customer={
      name:field('customer_name').value.trim(),
      cpf:digits(field('customer_cpf').value),
      email:field('customer_email').value.trim(),
      phone:digits(field('customer_phone').value)
    };
    const address={
      zip:digits(field('shipping_zip').value),
      street:field('shipping_street').value.trim(),
      number:field('shipping_number').value.trim(),
      complement:field('shipping_complement').value.trim(),
      neighborhood:field('shipping_neighborhood').value.trim(),
      city:field('shipping_city').value.trim(),
      state:field('shipping_state').value.trim().toUpperCase()
    };
    const shipping={mode:shippingMode(checkoutSnapshot.shipping),company:checkoutSnapshot.shipping.company,service:checkoutSnapshot.shipping.service};
    testButton.disabled=true;
    setMessage('Executando simulação segura no servidor…');
    try{
      const {data,error}=await db.functions.invoke('checkout-validate',{
        body:{items,customer,address,shipping,payment_method:payment}
      });
      if(error){
        let detail=data?.error||data?.message||'';
        try{
          if(error.context && typeof error.context.json==='function'){
            const response=await error.context.json();
            detail=response?.error||response?.message||detail;
          }
        }catch(_){}
        throw new Error(detail||error.message||'Falha de comunicação com checkout-validate.');
      }
      if(data?.mode!=='dry_run'||data.can_create_order!==false){
        throw new Error(data?.error||data?.message||
          'Resposta inesperada da função checkout-validate. Verifique se a versão correta foi publicada.');
      }
      const box=document.getElementById('checkout-review');
      const total=box?.querySelector('p');
      if(total)total.textContent=data.shipping.mode==='arrange'
        ? 'Simulação: produtos '+money(data.subtotal)+' | Frete a combinar (não incluído) | Total dos produtos '+money(data.total)
        : 'Simulação: produtos '+money(data.subtotal)+' | Frete '+money(data.shipping.price)+' | Total '+money(data.total);
      setMessage('Simulação aprovada! Total: '+money(data.total)+
        '. Nenhum pedido foi criado. A finalização continua desabilitada.');
    }catch(err){
      setMessage('Simulação não concluída: '+(err?.message||'verifique os dados e tente novamente.'));
    }finally{testButton.disabled=false;}
  });
  const createNote=document.createElement('small');
  createNote.style.display='block';
  createNote.style.marginTop='8px';
  createNote.textContent='Criação de pedidos ainda bloqueada. A simulação acima não altera o estoque.';
  if(submit){
    submit.after(createNote);
    syncPublicSubmit();
  }
  function syncPublicSubmit(){
    if(!submit)return;
    submit.disabled=!publicCheckout||!reviewedTotals||!challengeToken||publicSubmitting||Boolean(publicOrderLink);
    submit.setAttribute('aria-disabled',String(submit.disabled));
  }
  if(publicCheckout&&submit){
    const automaticPayment=form.querySelector('[value="mercado_pago"]');
    automaticPayment.disabled=true;
    automaticPayment.closest('label').remove();
    form.querySelector('[value="pix_whatsapp"]').checked=true;
    dialog.querySelector('.checkout-notice').textContent='Ao confirmar, a loja reserva os itens por 30 minutos. Combine o pagamento com a loja pelo WhatsApp.';
    form.querySelector('p > strong').parentElement.hidden=true;
    submit.textContent='Reservar pedido';
    createNote.textContent='A reserva e o total são confirmados pelo servidor.';
    const challenge=document.createElement('div');
    submit.before(challenge);
    const script=document.createElement('script');
    script.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async=true;
    script.addEventListener('load',()=>window.turnstile.ready(()=>{
      widgetId=window.turnstile.render(challenge,{
        sitekey:turnstileSiteKey, action:'public_checkout',
        callback:token=>{challengeToken=token;syncPublicSubmit();},
        'expired-callback':()=>{challengeToken='';syncPublicSubmit();},
        'error-callback':()=>{challengeToken='';syncPublicSubmit();createNote.textContent='A verificação falhou. Atualize a página e tente novamente.';}
      });
    }));
    script.addEventListener('error',()=>{
      createNote.textContent='A verificação de segurança está indisponível.';
    });
    document.head.append(script);
  }
  dialog.addEventListener('cancel',event=>{if(publicSubmitting)event.preventDefault();});
  function buildOrderPayload(){
    if(!checkoutSnapshot||!checkoutRequestKey)return null;
    const payment=form.querySelector('input[name="payment_method"]:checked')?.value;
    return {
      request_key:checkoutRequestKey,
      items:checkoutSnapshot.items.map(x=>({product_id:x.id,quantity:x.qty})),
      customer:{
        name:field('customer_name').value.trim(),
        cpf:digits(field('customer_cpf').value),
        email:field('customer_email').value.trim(),
        phone:digits(field('customer_phone').value)
      },
      address:{
        zip:digits(field('shipping_zip').value),
        street:field('shipping_street').value.trim(),
        number:field('shipping_number').value.trim(),
        complement:field('shipping_complement').value.trim(),
        neighborhood:field('shipping_neighborhood').value.trim(),
        city:field('shipping_city').value.trim(),
        state:field('shipping_state').value.trim().toUpperCase()
      },
      shipping:{
        mode:shippingMode(checkoutSnapshot.shipping),
        company:checkoutSnapshot.shipping.company,
        service:checkoutSnapshot.shipping.service
      },
      payment_method:payment
    };
  }
  // Ferramenta de homologação: apenas localhost e administrador autenticado.
  // A Edge Function ainda aplica sua própria autenticação e chave de bloqueio.
  if(['localhost','127.0.0.1'].includes(location.hostname)){
    const createTestButton=document.createElement('button');
    createTestButton.type='button';
    createTestButton.className='btn btn-ghost';
    createTestButton.textContent='Criar pedido de teste (administrador)';
    createTestButton.style.marginTop='12px';
    const createTestInfo=document.createElement('small');
    createTestInfo.style.display='block';
    createTestInfo.textContent='Apenas homologação local. Se a criação for habilitada no Supabase, este teste registra um pedido e reserva estoque REAL. Não realiza cobrança.';
    createNote.after(createTestButton,createTestInfo);
    let createdOrder=null;
    createTestButton.addEventListener('click',async()=>{
      if(createdOrder){
        setMessage('Pedido de teste já criado nesta tentativa: nº '+createdOrder+'. Consulte o painel administrativo.');
        return;
      }
      if(!form.reportValidity()||!cpfValid(field('customer_cpf').value)){
        setMessage('Confira os dados do cliente, inclusive o CPF.');
        return;
      }
      if(document.getElementById('checkout-review')?.dataset.validation!=='ok'){
        setMessage('Aguarde a validação dos produtos e do frete.');
        return;
      }
      const client=window.getAdminSupabaseClient?.();
      if(!client){setMessage('Faça login como administrador antes de testar.');return;}
      const {data:{session},error:sessionError}=await client.auth.getSession();
      if(sessionError||!session){setMessage('Faça login como administrador antes de testar.');return;}
      const payload=buildOrderPayload();
      if(!payload?.payment_method){setMessage('Escolha uma forma de pagamento.');return;}
      if(!confirm('ATENÇÃO: se o Supabase estiver habilitado, esta ação criará um pedido e reservará estoque REAL, sem cobrar. Deseja continuar?'))return;
      createTestButton.disabled=true;
      setMessage('Enviando pedido de teste ao servidor…');
      try{
        const {data,error}=await client.functions.invoke('checkout-create-order',{body:payload});
        if(error){
          let detail=error.message;
          try{detail=(await error.context?.json())?.error||detail;}catch(_){}
          throw new Error(detail);
        }
        if(data?.mode!=='sandbox_order'||!data?.order?.order_number)
          throw new Error('Resposta inesperada da criação de pedidos.');
        createdOrder=data.order.order_number;
        setMessage('Pedido de teste nº '+createdOrder+' registrado! Nenhuma cobrança foi iniciada.'+
          (shippingMode(checkoutSnapshot.shipping)==='quote'?'':' A entrega ainda deve ser combinada com a loja.'));
        createTestButton.textContent='Pedido nº '+createdOrder+' criado';
        createTestButton.disabled=true;
        let ordersLink=document.getElementById('checkout-test-orders-link');
        if(!ordersLink){
          ordersLink=document.createElement('a');
          ordersLink.id='checkout-test-orders-link';
          ordersLink.href='admin.html';
          ordersLink.className='btn btn-ghost';
          ordersLink.textContent='Abrir painel para acompanhar o pedido';
          ordersLink.style.display='inline-block';
          ordersLink.style.marginTop='12px';
          createTestInfo.after(ordersLink);
        }
        if(shippingMode(checkoutSnapshot.shipping)!=='quote'){
          const number=digits(typeof cfg!=='undefined'?cfg.whatsapp:'');
          if(/^\d{12,15}$/.test(number) && !document.getElementById('checkout-test-whatsapp-link')){
            const link=document.createElement('a');
            link.id='checkout-test-whatsapp-link';
            link.className='btn btn-ghost';
            link.textContent='Combinar entrega pelo WhatsApp';
            link.target='_blank';
            link.rel='noopener noreferrer';
            const text='Olá! Quero combinar a entrega'+
              ' do pedido #'+createdOrder+' da Achadinhos da BIA. Meu CEP é '+digits(field('shipping_zip').value)+'.';
            link.href='https://wa.me/'+number+'?text='+encodeURIComponent(text);
            ordersLink.after(link);
          }
        }
      }catch(error){
        setMessage('Pedido não confirmado: '+(error?.message||'Falha desconhecida')+'. Se houve falha de rede, confira os pedidos antes de tentar novamente.');
        createTestButton.disabled=false;
      }
    });
  }
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    if(!publicCheckout||!reviewedTotals||!challengeToken||publicSubmitting||publicOrderLink||!db)return;
    const payload=buildOrderPayload();
    if(!payload||!form.reportValidity())return;
    const whatsappNumber=digits(window.STORE_CONFIG?.whatsapp);
    if(!/^\d{12,15}$/.test(whatsappNumber)){
      setMessage('O atendimento pelo WhatsApp está indisponível.');
      return;
    }
    if(payload.address.zip!==checkoutSnapshot.destinationZip){
      setMessage('O CEP mudou. Volte ao carrinho e selecione o frete para o novo CEP.');
      return;
    }
    publicSubmitting=true;
    closeButton.disabled=true;
    syncPublicSubmit();
    setMessage('Confirmando a reserva com a loja…');
    try{
      const {data,error}=await db.functions.invoke('checkout-create-order',{body:{
        ...payload, ...reviewedTotals, mode:'public_order', challenge_token:challengeToken
      }});
      if(error){
        const detail=await error.context?.json?.().catch(()=>null);
        throw new Error(detail?.error||'Não foi possível confirmar a reserva. Tente novamente neste checkout.');
      }
      const order=data?.mode==='public_order'?data.order:null;
      if(!order?.order_number)throw new Error('Reserva sem confirmação. Tente novamente neste checkout.');
      const expired=Date.parse(order.payment_expires_at)<=Date.now();
      setMessage(expired?'O prazo da reserva nº '+order.order_number+' já terminou.'
        :'Pedido nº '+order.order_number+' recebido. Total: '+money(order.total)+'. Combine o pagamento com a loja pelo WhatsApp.'+
          (payload.shipping.mode==='arrange'?' A entrega será combinada separadamente.':''));
      publicOrderLink=document.createElement('a');
      publicOrderLink.className='btn btn-ghost';
      publicOrderLink.textContent='Falar com a loja no WhatsApp';
      publicOrderLink.target='_blank';
      publicOrderLink.rel='noopener noreferrer';
      publicOrderLink.href='https://wa.me/'+whatsappNumber+'?text='+
        encodeURIComponent('Olá! Gostaria de falar sobre o pedido #'+order.order_number+' da Achadinhos da BIA.');
      createNote.after(publicOrderLink);
      window.removePurchasedCartItems?.(checkoutSnapshot.items);
      if(typeof refresh==='function')void refresh();
    }catch(error){
      setMessage(error.message);
    }finally{
      publicSubmitting=false;
      closeButton.disabled=false;
      challengeToken='';
      syncPublicSubmit();
      if(widgetId!==undefined)window.turnstile.reset(widgetId);
    }
  });
})();
