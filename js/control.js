/* ==========================================================================
   Portal de Control - Combuses

   Para las personas de control: las tarjetas de despacho de todos los buses,
   lo que dijo cada conductor contra lo que contó el sensor, la plata de cada
   viaje, y los informes por fechas.

   Todo sale de Supabase (almacentro/enturnes/sql/tarjeta_despacho.sql):
     v_tarjeta_viajes          un renglón por viaje, con todo junto
     tarjeta_viajes            el detalle de cada apertura de puerta
     civica_lecturas, tarjeta_pasajeros_conductor, tarjeta_tiquetes
                               lo que escribió el conductor y sus correcciones
     civica_danos              los daños del validador, con foto
     tarjeta_viajes_manual     control y observaciones de cada viaje
     tarjeta_dia_manual        despachadores del día
   Corregir, aprobar y escribir solo lo puede una cuenta que esté en
   tarjeta_revisores: lo dice Supabase, no esta página. Nada se borra: una
   corrección es otro renglón con quién, cuándo y por qué.
   ========================================================================== */
(function () {
  "use strict";

  var cfg = window.CONTROL_CONFIG;
  if (!cfg || !window.supabase) {
    document.body.innerHTML = '<p class="caja-error" style="margin:24px">No cargó la página completa. Revise la conexión y recargue.</p>';
    return;
  }
  var client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "control-combuses-sesion" },
  });

  var ZONA = "America/Bogota";
  var HORA_MS = 3600 * 1000;

  var CAMPOS_VIAJE = [
    "clave", "dia", "interno", "placa", "viaje", "sin_despacho", "salio_cancelado", "hora_salida", "llego_en",
    "ruta", "itinerario", "punto_salida", "punto_llegada", "conductor", "pasajeros", "pasajeros_sensor", "subidas", "recortados", "estado_calculo",
    "civica_lectura", "civicas", "estado_civica", "lectura_corregida", "dano_id", "dano_estado",
    "tiquetes_escaneados", "tiquetes_corregidos", "control", "observaciones",
    "pasajeros_conductor", "pasajeros_conductor_corregidos", "pasajeros_conductor_en", "diferencia_con_sensor",
    "tarifa", "plata_conductor", "plata_sensor", "diferencia_plata",
  ].join(",");

  var CAMPOS_REGISTRO = "id,clave_viaje,dia,interno,cedula,nombre,origen,corrige_a,motivo,escrita_por_correo,escrita_en";

  // Lo que el conductor escribe en cada despacho, y dónde se guarda.
  var TIPOS = {
    civica: { nombre: "Cívica", que: "la cívica", tabla: "civica_lecturas", columna: "lectura", largo: 9, etiqueta: "Número del validador" },
    pasajeros: { nombre: "Pasajeros que dice el conductor", que: "los pasajeros del conductor", tabla: "tarjeta_pasajeros_conductor", columna: "cantidad", largo: 2, etiqueta: "Pasajeros" },
    tiquetes: { nombre: "Tiquetes escaneados", que: "los tiquetes", tabla: "tarjeta_tiquetes", columna: "cantidad", largo: 3, etiqueta: "Tiquetes" },
  };

  var ESTADO_CIVICA = {
    ok: ["ok", "Cuadra"],
    falta_lectura: ["", "Falta la lectura"],
    sin_lectura_anterior: ["", "Sin lectura anterior del bus"],
    falta_lectura_anterior: ["", "Falta la del viaje anterior"],
    // los de antes de la v12 (cívicas = lectura siguiente - la suya), por si la base todavía no cambió
    pendiente_cierre: ["", "Se completa en el próximo despacho"],
    falta_lectura_siguiente: ["", "Falta la del viaje siguiente"],
    dano_por_revisar: ["revisa", "Daño por revisar"],
    bajo: ["mal", "El número bajó"],
    salto: ["revisa", "Subió de más"],
  };

  // La base escogida se recuerda en este navegador (la persona de una base casi siempre mira la suya).
  var GUARDAR_BASE = "control-combuses-base";
  function baseGuardada() {
    try { return localStorage.getItem(GUARDAR_BASE) || ""; } catch (_) { return ""; }
  }
  function guardarBase(base) {
    try { if (base) localStorage.setItem(GUARDAR_BASE, base); else localStorage.removeItem(GUARDAR_BASE); } catch (_) {}
  }

  var state = {
    user: null,
    revisor: false,
    vista: null,
    dia: {
      fecha: null, filas: null, error: null, cargando: false, cargadoEn: null, conBases: false,
      filtro: "todos", buscar: "", ruta: "", base: baseGuardada(), orden: { campo: "clave", desc: false },
      verTodosSinLlenar: false,
    },
    bus: {
      interno: null, fecha: null, filas: null, extra: {}, historial: null, danos: [], diaManual: null,
      manualViaje: {}, abiertos: {}, error: null, cargando: false, base: "",
    },
    inf: { desde: null, hasta: null, por: "interno", base: baseGuardada(), filas: null, porBus: null, conBases: false,
      error: null, cargando: false, progreso: 0, orden: null },
    // Personal de la empresa (sql v10): quién leyó el código del bus, en qué viaje (la pestaña Personal)
    ges: { fecha: null, registros: null, fotos: {}, error: null, cargando: false },
    // Por conductor (sql v15): de los que trabajaron según el biométrico, quién llenó la tarjeta y quién no
    con: { fecha: null, personas: null, error: null, cargando: false, base: baseGuardada(), estado: "", sinFuncion: false,
      sinMarcaNiViajes: 0 },
    // Alistamiento (sql v16): la revisión diaria de cada bus (la app de alistamiento del SICOV)
    alist: { fecha: null, buses: null, error: null, cargando: false, base: baseGuardada(), estado: "", sinFuncion: false,
      fallas: {}, sueltos: [], cargadoEn: null },
    // Preoperacional de las rutas (13-dic-2026): los avisos al celular y quién revisó
    preop: { fecha: null, datos: null, error: null, cargando: false, ruta: "", filtro: "", sinFuncion: false, cargadoEn: null },
    // Novedades del conductor (sql v11): trasbordo, varado, accidente u otra, con su video
    nov: { desde: null, hasta: null, lista: null, error: null, cargando: false, hay: true, tipo: "", limpiado: false },
    // La fila de los puntos y los metidos a mano (sql v20)
    fila: { filas: null, flota: [], aMano: [], diario: [], hayAMano: true, hayDiario: true, error: null, cargando: false, cargadoEn: null },
    // Alarmas de arriba (v0.23.0): GPS muerto, bus sin despacho por la carretera, llegó sin despacho
    alarmas: { lista: [], abierta: false, flota: [], llegados: [], turnos: null, turnosEn: 0, sinTurnos: false, cargando: false,
      error: null, bienEn: 0, desde: 0, silencio: {} },
    // Movilidad: la Base de datos de Movilidad 2026 (movilidad.sql: ajustes y archivos planos)
    mov: { desde: null, hasta: null, datos: null, filas: null, error: null, cargando: false, resumenAbierto: false,
      noRealizadosPromesa: null,
      entradas: true, salidas: true, tablas: true, cargadoEn: null, armandoExcel: false,
      filtro: { dia: "", base: "", difNeg: false, metro20: false, texto: "", vehiculos: [] } },
    v8: false,
  };

  // ================================================================ utilidades
  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function n(x) { return Number(x) || 0; }

  var fmtFecha = new Intl.DateTimeFormat("en-CA", { timeZone: ZONA, year: "numeric", month: "2-digit", day: "2-digit" });
  var fmtHora = new Intl.DateTimeFormat("es-CO", { timeZone: ZONA, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  var fmtLarga = new Intl.DateTimeFormat("es-CO", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" });
  var fmtMomento = new Intl.DateTimeFormat("es-CO", { timeZone: ZONA, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  var fmtCorta = new Intl.DateTimeFormat("es-CO", { timeZone: "UTC", day: "numeric", month: "short" });

  function fechaDe(ms) { return fmtFecha.format(new Date(ms)); }
  // El día de la tarjeta es el de la empresa: de 2:30 a. m. a 2:30 a. m. del día siguiente
  // (cfg.DIA_EMPIEZA_MIN). A la 1 de la mañana todavía es "ayer".
  var CORTE_MIN = cfg.DIA_EMPIEZA_MIN == null ? 150 : Number(cfg.DIA_EMPIEZA_MIN);
  function diaDeHoy() { return fechaDe(Date.now() - CORTE_MIN * 60 * 1000); }
  function horaDelCorte() {
    var h = Math.floor(CORTE_MIN / 60), m = CORTE_MIN % 60;
    return (h % 12 || 12) + ":" + (m < 10 ? "0" : "") + m + (h < 12 ? " a. m." : " p. m.");
  }
  function textoCorte() { return "de " + horaDelCorte() + " a " + horaDelCorte() + " del día siguiente"; }
  function esFecha(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")); }

  // Al cambiar una fecha se ve de una vez, sin tocar Ver (pedido del usuario el 20-oct-2026). Se espera medio
  // segundo por si la persona sigue escribiendo, y un año a medio escribir (0002, 0020, 0202...) no cuenta.
  function fechaRazonable(s) { return esFecha(s) && s >= "2020-01-01" && s <= "2099-12-31"; }
  function alCambiarFechas(ids, accion) {
    var espera = null;
    ids.forEach(function (id) {
      $(id).addEventListener("change", function () {
        clearTimeout(espera);
        espera = setTimeout(function () {
          if (ids.every(function (x) { return fechaRazonable($(x).value); })) accion();
        }, 500);
      });
    });
  }
  function sumarDias(fecha, dias) {
    var d = new Date(fecha + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + dias);
    return d.toISOString().slice(0, 10);
  }
  function diasEntre(a, b) { return Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / (24 * HORA_MS)); }
  function hora(iso) { return iso ? fmtHora.format(new Date(iso)) : "—"; }
  function momento(iso) { return iso ? fmtMomento.format(new Date(iso)) : ""; }
  function fechaCorta(fecha) { return fmtCorta.format(new Date(fecha + "T12:00:00Z")); }
  function fechaLarga(fecha) {
    var s = fmtLarga.format(new Date(fecha + "T12:00:00Z"));
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function miles(x) { return String(Math.round(Math.abs(x))).replace(/\B(?=(\d{3})+(?!\d))/g, "."); }
  function pesos(x) { return x == null ? "—" : (x < 0 ? "−$" : "$") + miles(x); }
  function pesosDif(x) { return x == null ? "—" : x > 0 ? "+" + pesos(x) : pesos(x); }
  function numDif(x) { return x == null ? "—" : x > 0 ? "+" + x : x < 0 ? "−" + Math.abs(x) : "0"; }
  // Menos que el sensor (puede faltar plata) va en rojo; más, en naranja; igual, en verde.
  function claseDif(x) { return x == null ? "" : x < 0 ? "dif-mal" : x > 0 ? "dif-mas" : "dif-cero"; }

  function capitalizar(s) {
    return String(s || "").toLowerCase().replace(/(^|\s)(\S)/g, function (_, e, l) { return e + l.toUpperCase(); });
  }

  var PALABRAS_RUTA = { tunel: "Túnel", ccsandiego: "CC San Diego", terminalnorte: "Terminal Norte" };
  // "Almacentro-Tunel-Aeropuerto" -> "Almacentro → Túnel → Aeropuerto"
  function rutaLegible(s) {
    var tramos = String(s || "").split(/\s*-\s*/).filter(Boolean);
    if (!tramos.length) return "";
    return tramos.map(function (t) {
      return PALABRAS_RUTA[t.toLowerCase().replace(/\s+/g, "")] || capitalizar(t);
    }).join(" → ");
  }
  // Los nombres de Sonar de los itinerarios que se despachan; se completan con los que traen los viajes.
  var NOMBRES_ITINERARIO = {
    "4500": "Terminalnorte-autopista-aeropuerto", "4501": "Aeropuerto-autopista-terminalnorte",
    "4502": "Nutibara-exposiciones-tunel-aeropuerto", "4503": "Aeropuerto-Tunel-Exposiciones-Nutibara",
    "4504": "ccsandiego-tunel-aeropuerto", "4505": "Almacentro-Tunel-Aeropuerto", "4507": "Aeropuerto - Tunel - ccsandiego",
  };
  function aprenderNombres(filas) {
    (filas || []).forEach(function (f) { if (f.ruta && f.itinerario) NOMBRES_ITINERARIO[f.ruta] = f.itinerario; });
  }
  function nombreItinerario(id) { return rutaLegible(NOMBRES_ITINERARIO[id] || "") || (id ? "Ruta " + id : ""); }
  // Sin despacho, Sonar no dice el itinerario: el viaje a viaje dice cuál se parece (sql v7), y el viaje
  // sigue siendo sin despacho.
  function nombreRuta(f) {
    if (f.sin_despacho) return f.itinerario_estimado ? "Sin despacho · como " + nombreItinerario(f.itinerario_estimado) : "Sin despacho";
    return rutaLegible(f.itinerario) || (f.ruta ? "Ruta " + f.ruta : "Sin itinerario");
  }

  function compararInternos(a, b) {
    var x = parseInt(a, 10), y = parseInt(b, 10);
    if (!isNaN(x) && !isNaN(y) && x !== y) return x - y;
    return String(a).localeCompare(String(b));
  }

  function conTiempo(promesa, ms) {
    return Promise.race([
      promesa,
      new Promise(function (_, no) {
        setTimeout(function () { no(new Error("Supabase no respondió a tiempo")); }, ms || 25000);
      }),
    ]);
  }

  // Supabase entrega de a 1.000 renglones: se piden por tandas.
  async function traerTodo(armar, alAvanzar) {
    var PAGINA = 1000, desde = 0, todo = [];
    for (;;) {
      var res = await conTiempo(armar().range(desde, desde + PAGINA - 1), 40000);
      if (res.error) throw res.error;
      var lote = res.data || [];
      todo = todo.concat(lote);
      if (alAvanzar) alAvanzar(todo.length);
      if (lote.length < PAGINA) return todo;
      desde += PAGINA;
    }
  }

  // ---------------------------------------------------------------- las bases
  // La base de cada bus sale de la programación del día (v_programacion_turnos: fecha, vehiculo,
  // base). Si ese día no estaba programado, toma la última base que tuvo en los 7 días anteriores.
  var SIN_BASE = "Sin base";
  var basesGuardadas = {};          // "desde|hasta" -> { t, promesa de {bus: [[fecha, base], ...]} }

  function nombreBase(b) {
    var t = String(b == null ? "" : b).trim();
    var m = /^base\s*0*(\d+)$/i.exec(t);
    return m ? "Base " + m[1] : capitalizar(t);
  }

  function compararBases(a, b) {
    if (a === SIN_BASE || b === SIN_BASE) return (a === SIN_BASE) - (b === SIN_BASE);
    return String(a).localeCompare(String(b), "es", { numeric: true });
  }

  function traerBases(desde, hasta) {
    var k = desde + "|" + hasta;
    var g = basesGuardadas[k];
    if (g && Date.now() - g.t < 30 * 60 * 1000) return g.promesa;
    var promesa = traerTodo(function () {
      return client.from("v_programacion_turnos").select("fecha,vehiculo,base")
        .gte("fecha", sumarDias(desde, -7)).lte("fecha", hasta).order("fecha").order("vehiculo");
    }).then(function (filas) {
      var porBus = {};
      filas.forEach(function (x) {
        var bus = String(x.vehiculo == null ? "" : x.vehiculo).trim();
        if (!bus || !x.base) return;
        var lista = porBus[bus] || (porBus[bus] = []);
        if (!lista.length || lista[lista.length - 1][0] !== x.fecha) lista.push([x.fecha, nombreBase(x.base)]);
      });
      return porBus;
    });
    promesa.catch(function () { delete basesGuardadas[k]; });
    basesGuardadas[k] = { t: Date.now(), promesa: promesa };
    return promesa;
  }

  // La base de ese bus ese día ("" si no se pudo leer la programación).
  function baseEn(porBus, interno, dia) {
    if (!porBus) return "";
    var lista = porBus[String(interno == null ? "" : interno).trim()] || [];
    var base = "";
    for (var i = 0; i < lista.length && lista[i][0] <= dia; i++) base = lista[i][1];
    return base || SIN_BASE;
  }

  function ponerBases(filas, porBus) {
    filas.forEach(function (f) { f.base = baseEn(porBus, f.interno, f.dia); });
  }

  function opcionesBases(sel, filas, elegida) {
    var cuantos = {};
    filas.forEach(function (f) { (cuantos[f.base] || (cuantos[f.base] = {}))[f.interno] = 1; });
    sel.innerHTML = '<option value="">Todas las bases</option>' + Object.keys(cuantos).sort(compararBases).map(function (b) {
      var nb = Object.keys(cuantos[b]).length;
      return '<option value="' + esc(b) + '">' + esc(b + " · " + nb + (nb === 1 ? " bus" : " buses")) + "</option>";
    }).join("");
    sel.value = cuantos[elegida] ? elegida : "";
    return sel.value;
  }

  function textoError(err) {
    var m = (err && (err.message || err.error_description)) || String(err || "");
    if (err && err.code === "42501") return "Esta cuenta no tiene permiso para eso.";
    if (err && err.code === "23505") return "Alguien ya lo guardó o lo corrigió mientras tanto. Se recargó la tarjeta: revise y vuelva a intentar.";
    if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return "No hay conexión con Supabase. Revise el internet.";
    if (/JWT expired/i.test(m)) return "La sesión venció. Salga y vuelva a entrar.";
    return m || "Algo salió mal.";
  }

  var avisoTimer = null;
  function aviso(texto, tono) {
    var box = $("aviso");
    box.textContent = texto;
    box.setAttribute("data-tono", tono || "");
    box.hidden = false;
    clearTimeout(avisoTimer);
    avisoTimer = setTimeout(function () { box.hidden = true; }, tono === "mal" ? 7000 : 3500);
  }

  // ---------------------------------------------------------------- el aviso de "cargando"
  // Mientras trae datos, un aviso encima de la pantalla para que se vea que está trabajando y no se toque otra cosa
  // (pedido del usuario el 20-oct-2026). Sale si tarda más de un cuarto de segundo, nunca se queda pegado más de
  // 90 s, y la recarga sola del día (cada 2 minutos) no lo muestra.
  var cargas = {}, cargaN = 0, cargaTimer = null;
  function empezarCarga(texto) {
    var id = ++cargaN;
    cargas[id] = { texto: texto, detalle: "" };
    pintarCarga();
    var seguro = setTimeout(terminar, 90 * 1000);
    function terminar() { clearTimeout(seguro); delete cargas[id]; pintarCarga(); }
    terminar.detalle = function (t) { if (cargas[id]) { cargas[id].detalle = t; pintarCarga(); } };
    return terminar;
  }
  function sinCarga() {}
  sinCarga.detalle = function () {};
  function pintarCarga() {
    var ids = Object.keys(cargas), modal = $("cargandoModal");
    if (!ids.length) {
      clearTimeout(cargaTimer);
      cargaTimer = null;
      modal.hidden = true;
      return;
    }
    var c = cargas[ids[ids.length - 1]];
    $("cargandoTexto").textContent = c.texto;
    $("cargandoDetalle").textContent = c.detalle || "";
    if (modal.hidden && !cargaTimer) {
      cargaTimer = setTimeout(function () {
        cargaTimer = null;
        if (Object.keys(cargas).length) modal.hidden = false;
      }, 250);
    }
  }

  function chip(tono, texto) { return '<span class="chip" data-tono="' + (tono || "") + '">' + esc(texto) + "</span>"; }

  function cajaError(texto, accion) {
    return '<div class="caja-error">' + esc(texto) +
      (accion ? '<button class="btn btn-chico" type="button" data-accion="' + accion + '">Reintentar</button>' : "") + "</div>";
  }

  // ================================================================ la hoja (ventana encima)
  var alCerrarHoja = null;
  function abrirHoja(titulo, html, alAbrir) {
    $("hojaTitulo").textContent = titulo;
    $("hojaCuerpo").innerHTML = html;
    $("hoja").hidden = false;
    if (alAbrir) alAbrir($("hojaCuerpo"));
    var primero = $("hojaCuerpo").querySelector("input, textarea, select, button");
    if (primero) primero.focus();
  }
  function cerrarHoja() {
    $("hoja").hidden = true;
    $("hojaCuerpo").innerHTML = "";
    if (alCerrarHoja) { alCerrarHoja(); alCerrarHoja = null; }
  }

  // ================================================================ entrar y salir
  function mostrarEntrar() {
    state.user = null;
    pintarAlarmas();
    $("app").hidden = true;
    $("vistaEntrar").hidden = false;
    $("btnEntrar").disabled = false;
    setTimeout(function () { $("entrarCorreo").focus(); }, 0);
  }

  async function entrar(user) {
    state.user = user;
    $("quienCorreo").textContent = user.email || "";
    $("vistaEntrar").hidden = true;
    $("app").hidden = false;
    // ¿Puede corregir? Lo dice la base (tarjeta_revisores).
    state.revisor = false;
    try {
      var r = await conTiempo(client.rpc("tarjeta_es_revisor"), 15000);
      state.revisor = r.data === true;
    } catch (_) { /* queda en solo lectura */ }
    // ¿Ya corrieron la v7 del SQL? Con ella llega el itinerario estimado de los viajes sin despacho.
    try {
      var v7 = await conTiempo(client.from("v_tarjeta_viajes").select("itinerario_estimado").limit(1), 15000);
      if (!v7.error && CAMPOS_VIAJE.indexOf("itinerario_estimado") < 0) CAMPOS_VIAJE += ",itinerario_estimado";
    } catch (_) { /* sin la v7: los sin despacho salen sin itinerario */ }
    // ¿Y la v8? Con ella llegan los gestores que se restaron de cada viaje.
    try {
      var v8 = await conTiempo(client.from("v_tarjeta_viajes").select("gestores").limit(1), 15000);
      state.v8 = !v8.error;
      if (state.v8 && CAMPOS_VIAJE.indexOf(",gestores") < 0) CAMPOS_VIAJE += ",gestores";
    } catch (_) { state.v8 = false; }
    // ¿Y la v10? Con ella llega el personal de la empresa que se registró en cada viaje.
    try {
      var v10 = await conTiempo(client.from("v_tarjeta_viajes").select("personal").limit(1), 15000);
      state.v10 = !v10.error;
      if (state.v10 && CAMPOS_VIAJE.indexOf(",personal") < 0) CAMPOS_VIAJE += ",personal,personal_detalle";
    } catch (_) { state.v10 = false; }
    // ¿Y la v17? El conductor registra al personal que no tiene internet: llega de dónde salió cada registro y un
    // despachador lo puede anular.
    try {
      var v17 = state.v10 ? await conTiempo(client.from("v_personal_viajes").select("origen").limit(1), 15000) : { error: true };
      state.v17 = !v17.error;
      if (state.v17 && CAMPOS_PERSONAL.indexOf(",origen") < 0) {
        CAMPOS_PERSONAL += ",origen";
        CAMPOS_PERSONAL_HOJA += ",origen";
      }
    } catch (_) { state.v17 = false; }
    var rol = $("quienRol");
    rol.textContent = state.revisor ? "Puede corregir" : "Solo lectura";
    rol.setAttribute("data-tono", state.revisor ? "ok" : "revisa");
    rol.title = state.revisor
      ? "Esta cuenta está en tarjeta_revisores: puede corregir, aprobar daños y escribir control."
      : "Esta cuenta puede ver todo, pero no corregir. Para corregir, hay que agregarla a tarjeta_revisores en Supabase.";
    enrutar();
    state.alarmas.desde = Date.now();
    cargarAlarmas();
  }

  async function alEntrar(ev) {
    ev.preventDefault();
    var correo = $("entrarCorreo").value.trim();
    var clave = $("entrarClave").value;
    var error = $("entrarError");
    error.hidden = true;
    if (!correo || !clave) {
      error.textContent = "Escriba el correo y la clave.";
      error.hidden = false;
      return;
    }
    $("btnEntrar").disabled = true;
    $("btnEntrar").textContent = "Entrando…";
    try {
      var res = await conTiempo(client.auth.signInWithPassword({ email: correo, password: clave }), 20000);
      if (res.error) throw res.error;
      $("entrarClave").value = "";
      await entrar(res.data.user);
    } catch (err) {
      error.textContent = /invalid login credentials/i.test(err && err.message) ? "El correo o la clave no son correctos." : textoError(err);
      error.hidden = false;
    } finally {
      $("btnEntrar").disabled = false;
      $("btnEntrar").textContent = "Entrar";
    }
  }

  // ================================================================ las secciones (#/dia, #/bus, #/informes)
  function enrutar() {
    if (!state.user) return;
    var partes = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    var vista = ["dia", "fila", "bases", "conductores", "alistamiento", "preoperacional", "bus", "informes", "movilidad", "gestores", "novedades"].indexOf(partes[0]) >= 0 ? partes[0] : "dia";
    mostrarVista(vista);
    if (vista === "dia") {
      abrirDia(esFecha(partes[1]) ? partes[1] : state.dia.fecha || diaDeHoy());
    } else if (vista === "fila") {
      abrirFila();
    } else if (vista === "bases") {
      abrirBases(esFecha(partes[1]) ? partes[1] : state.dia.fecha || diaDeHoy());
    } else if (vista === "conductores") {
      abrirConductores(esFecha(partes[1]) ? partes[1] : state.con.fecha || state.dia.fecha || diaDeHoy());
    } else if (vista === "alistamiento") {
      abrirAlistamiento(esFecha(partes[1]) ? partes[1] : state.alist.fecha || state.dia.fecha || diaDeHoy());
    } else if (vista === "preoperacional") {
      abrirPreop(esFecha(partes[1]) ? partes[1] : state.preop.fecha || diaDeHoy());
    } else if (vista === "bus") {
      abrirBus(partes[1] || state.bus.interno, esFecha(partes[2]) ? partes[2] : state.bus.fecha || state.dia.fecha || diaDeHoy());
    } else if (vista === "gestores") {
      abrirGestores(esFecha(partes[1]) ? partes[1] : state.ges.fecha || state.dia.fecha || diaDeHoy());
    } else if (vista === "novedades") {
      // Sin fechas: las de hoy.
      var hastaNov = esFecha(partes[2]) ? partes[2] : state.nov.hasta || diaDeHoy();
      abrirNovedades(esFecha(partes[1]) ? partes[1] : state.nov.desde || hastaNov, hastaNov);
    } else if (vista === "movilidad") {
      // Sin fechas: del primero del mes hasta ayer (los días ya cerrados).
      var hasta = esFecha(partes[2]) ? partes[2] : state.mov.hasta || sumarDias(diaDeHoy(), -1);
      abrirMovilidad(esFecha(partes[1]) ? partes[1] : state.mov.desde || hasta.slice(0, 8) + "01", hasta);
    } else {
      abrirInformes();
    }
  }

  function mostrarVista(vista) {
    state.vista = vista;
    $("vistaDia").hidden = vista !== "dia";
    $("vistaBases").hidden = vista !== "bases";
    $("vistaConductores").hidden = vista !== "conductores";
    $("vistaAlistamiento").hidden = vista !== "alistamiento";
    $("vistaPreop").hidden = vista !== "preoperacional";
    $("vistaBus").hidden = vista !== "bus";
    $("vistaInformes").hidden = vista !== "informes";
    $("vistaGestores").hidden = vista !== "gestores";
    $("vistaMovilidad").hidden = vista !== "movilidad";
    $("vistaNovedades").hidden = vista !== "novedades";
    $("vistaFila").hidden = vista !== "fila";
    Array.prototype.forEach.call(document.querySelectorAll("[data-pestana]"), function (a) {
      if (a.getAttribute("data-pestana") === vista) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    actualizarPestanas();
  }

  // Las pestañas recuerdan el día y el bus que se estaban viendo.
  function actualizarPestanas() {
    var dia = document.querySelector('[data-pestana="dia"]');
    var bus = document.querySelector('[data-pestana="bus"]');
    if (state.dia.fecha) dia.href = "#/dia/" + state.dia.fecha;
    if (state.dia.fecha) document.querySelector('[data-pestana="bases"]').href = "#/bases/" + state.dia.fecha;
    if (state.con.fecha || state.dia.fecha) document.querySelector('[data-pestana="conductores"]').href = "#/conductores/" + (state.con.fecha || state.dia.fecha);
    if (state.alist.fecha || state.dia.fecha) document.querySelector('[data-pestana="alistamiento"]').href = "#/alistamiento/" + (state.alist.fecha || state.dia.fecha);
    if (state.preop.fecha) document.querySelector('[data-pestana="preoperacional"]').href = "#/preoperacional/" + state.preop.fecha;
    if (state.bus.interno) bus.href = "#/bus/" + encodeURIComponent(state.bus.interno) + "/" + state.bus.fecha;
    if (state.ges.fecha) document.querySelector('[data-pestana="gestores"]').href = "#/gestores/" + state.ges.fecha;
    if (state.nov.desde) document.querySelector('[data-pestana="novedades"]').href = "#/novedades/" + state.nov.desde + "/" + state.nov.hasta;
    if (state.mov.desde) document.querySelector('[data-pestana="movilidad"]').href = "#/movilidad/" + state.mov.desde + "/" + state.mov.hasta;
  }

  // ================================================================ la plata del conductor, repartida
  // Igual que Mi tarjeta del portal del conductor (v1.16.1): los pasajeros que dice el conductor (máximo 19,
  // el cupo del bus) se reparten entre los que pagaron con tiquete, con la cívica y en efectivo, más el personal
  // de la empresa (va en los pasajeros, no paga). Los tres valen el pasaje. Las cívicas de un viaje son su
  // lectura menos la del despacho anterior del bus (civicas de la vista, v12 del 20-oct-2026: el conductor la
  // escribe ya hecho el viaje; si se repite, 0). Ej.: 19 pasajeros, 4 tiquetes y 1 cívica a $20.000 = $380.000:
  // $80.000 en tiquetes, $20.000 en cívica y $280.000 en efectivo (14). Mientras falta la lectura del viaje o la
  // del anterior, lo que no es tiquete va junto: "cívica o efectivo".
  var CUPO = 19;

  function civicasDe(f) { return f.civicas == null || n(f.civicas) < 0 ? null : n(f.civicas); }
  function enCivicas(k) { return k === 1 ? "1 cívica" : k + " cívicas"; }
  function listaY(partes) {
    return partes.length < 2 ? partes.join("") : partes.slice(0, -1).join(", ") + " y " + partes[partes.length - 1];
  }

  // Las partes nunca pasan de los que se cobran (así suman el total); sobran dice cuántos tiquetes y cívicas
  // hay de más. null si no hay pasajeros.
  function repartir(pasajeros, personal, tiquetes, civicas, tarifa) {
    if (pasajeros == null) return null;
    var pas = n(pasajeros);
    var per = Math.min(n(personal), pas);
    var r = {
      pasajeros: pas, personal: per, cobran: pas - per, tarifa: tarifa == null ? null : n(tarifa),
      tiquetes: null, civicas: null, efectivo: null, sinTiquete: null, sobran: 0,
      tiquetesEscritos: null, civicasLeidas: civicas == null ? null : n(civicas),
    };
    r.total = r.tarifa == null ? null : r.cobran * r.tarifa;
    if (tiquetes == null) return r;
    r.tiquetesEscritos = n(tiquetes);
    r.tiquetes = Math.min(r.tiquetesEscritos, r.cobran);
    r.sobran = Math.max(0, r.tiquetesEscritos + (r.civicasLeidas || 0) - r.cobran);
    if (r.civicasLeidas == null) {
      r.sinTiquete = r.cobran - r.tiquetes;
    } else {
      r.civicas = Math.min(r.civicasLeidas, r.cobran - r.tiquetes);
      r.efectivo = r.cobran - r.tiquetes - r.civicas;
    }
    return r;
  }
  function plataDe(r, k) { return r.tarifa == null || k == null ? null : k * r.tarifa; }
  function repartoDeViaje(f) {
    return repartir(f.pasajeros_conductor, f.personal, f.tiquetes_escaneados, civicasDe(f), f.tarifa);
  }

  // "4 tiquetes y 18 cívicas son más que los 19 pasajeros"
  function textoSobran(r) {
    var partes = [r.tiquetesEscritos + (r.tiquetesEscritos === 1 ? " tiquete" : " tiquetes")];
    if (r.civicasLeidas != null) partes.push(enCivicas(r.civicasLeidas));
    if (r.personal) partes.push(r.personal + " del personal");
    return listaY(partes) + " son más que los " + r.pasajeros + " pasajeros";
  }
  // Lo que está mal en la cuenta del conductor ("" si nada): más de 19, o más tiquetes y cívicas que pasajeros.
  function cuentaMal(r) {
    if (!r) return "";
    if (r.pasajeros > CUPO) return r.pasajeros + " pasajeros: el cupo del bus es " + CUPO;
    return r.sobran ? "No cuadra: " + textoSobran(r) : "";
  }
  // "19 pasajeros = 4 con tiquete ($80.000) + 1 con cívica ($20.000) + 14 en efectivo ($280.000)."
  function textoCuenta(r) {
    function con(k, que) { return k + " " + que + (r.tarifa != null ? " (" + pesos(k * r.tarifa) + ")" : ""); }
    if (r.tiquetes == null) {
      return r.pasajeros + " pasajeros" + (r.total != null ? " = " + pesos(r.total) : "") +
        ". Con los tiquetes se reparten en tiquete, cívica y efectivo.";
    }
    var partes = [con(r.tiquetes, "con tiquete")];
    if (r.civicas == null) {
      partes.push(con(r.sinTiquete, "en cívica o efectivo"));
    } else {
      partes.push(con(r.civicas, "con cívica"));
      partes.push(con(r.efectivo, "en efectivo"));
    }
    if (r.personal) partes.push(r.personal + " del personal (no se cobra)");
    return r.pasajeros + " pasajeros = " + partes.join(" + ") +
      (r.civicas == null ? ". Cívica y efectivo se separan con la lectura del validador de este viaje y la del anterior." : ".");
  }

  // ================================================================ resumen de un grupo de viajes
  function nuevoResumen(clave) {
    return {
      clave: clave, placa: "", conductores: [], rutas: [], buses: [], dias: [], bases: [],
      viajes: 0, sd: 0, sensor: 0, plataSensor: 0, subidas: 0,
      conductor: 0, plataConductor: 0, escribio: 0, comparados: 0,
      faltaCivica: 0, faltaPasajeros: 0, faltaTiquetes: 0,
      dif: 0, difPlata: 0, noCuadran: 0, civicas: 0, tiquetes: 0,
      // la plata del conductor repartida (ver repartir): tiquete, cívica, efectivo y lo que todavía no se sabe
      conReparto: 0, enTiquetes: 0, enCivica: 0, enEfectivo: 0, porSeparar: 0, sinRepartir: 0, cuentaMal: 0,
      revisarCivica: 0, danos: 0, enCurso: 0, corregidos: 0, sinLlenar: 0, personalEmpresa: 0, personalSinViaje: 0, sinInicio: 0, sonarOtro: 0,
      estadoBus: null, avisosBus: 0,     // cómo está el bus (tarjeta_buses_dia) / cuántos buses con aviso
    };
  }

  function agregarUnico(lista, valor) { if (valor && lista.indexOf(valor) < 0) lista.push(valor); }

  function sumarViaje(r, f) {
    r.viajes++;
    if (f.sin_despacho) r.sd++;
    if (f.placa && !r.placa) r.placa = f.placa;
    agregarUnico(r.conductores, f.conductor);
    agregarUnico(r.rutas, f.ruta);
    agregarUnico(r.buses, f.interno);
    agregarUnico(r.dias, f.dia);
    agregarUnico(r.bases, f.base);
    r.sensor += n(f.pasajeros_sensor);
    r.subidas += n(f.subidas);
    r.plataSensor += n(f.plata_sensor);
    if (f.pasajeros_conductor != null) {
      r.escribio++;
      r.conductor += n(f.pasajeros_conductor);
      r.plataConductor += n(f.plata_conductor);
    } else {
      r.faltaPasajeros++;
    }
    if (f.civica_lectura == null) r.faltaCivica++;
    if (f.tiquetes_escaneados == null) r.faltaTiquetes++;
    else r.tiquetes += n(f.tiquetes_escaneados);
    if (f.civicas != null) r.civicas += n(f.civicas);
    var rp = repartoDeViaje(f);
    if (rp && rp.tarifa != null) {
      if (rp.tiquetes == null) {
        r.sinRepartir += rp.total;
      } else {
        r.conReparto++;
        r.enTiquetes += plataDe(rp, rp.tiquetes);
        if (rp.civicas == null) {
          r.porSeparar += plataDe(rp, rp.sinTiquete);
        } else {
          r.enCivica += plataDe(rp, rp.civicas);
          r.enEfectivo += plataDe(rp, rp.efectivo);
        }
      }
    }
    if (cuentaMal(rp)) r.cuentaMal++;
    if (f.estado_civica === "bajo" || f.estado_civica === "salto") r.revisarCivica++;
    if (f.dano_estado === "reportado") r.danos++;
    if (f.lectura_corregida || f.tiquetes_corregidos || f.pasajeros_conductor_corregidos) r.corregidos++;
    if (sinLlenar(f)) r.sinLlenar++;
    r.personalEmpresa += n(f.personal);
    // La diferencia solo cuenta cuando el viaje ya llegó: en camino el sensor todavía puede contar.
    if (f.estado_calculo === "en_curso") {
      r.enCurso++;
    } else if (f.diferencia_con_sensor != null) {
      r.comparados++;
      r.dif += n(f.diferencia_con_sensor);
      r.difPlata += n(f.diferencia_plata);
      if (n(f.diferencia_con_sensor) !== 0) r.noCuadran++;
    }
  }

  // Lo que el conductor tiene que escribir en Mi tarjeta del portal y no escribió.
  function faltaEnViaje(f) {
    var falta = [];
    if (f.civica_lectura == null) falta.push("cívica");
    if (f.pasajeros_conductor == null) falta.push("pasajeros");
    if (f.tiquetes_escaneados == null) falta.push("tiquetes");
    return falta;
  }
  // Sin llenar: el viaje ya llegó y al conductor le falta algo. Los que van en camino todavía no cuentan.
  function sinLlenar(f) { return f.estado_calculo !== "en_curso" && faltaEnViaje(f).length > 0; }

  function resumir(filas, claveDe) {
    var grupos = {};
    filas.forEach(function (f) {
      var k = claveDe(f);
      sumarViaje(grupos[k] || (grupos[k] = nuevoResumen(k)), f);
    });
    return Object.keys(grupos).map(function (k) { return grupos[k]; });
  }

  // ---------------------------------------------------------------- cómo está cada bus
  // tarjeta_buses_dia: el programa revisa los 51 buses en cada vuelta y dice si alguno dejó de reportar.
  var CAMPOS_ESTADO_BUS = "dia,interno,placa,programado,viajes,pasajeros,aperturas,ultima_puerta,ultimo_gps," +
    "estado,aviso,historial,revisado_en,intento_en";
  var ESTADO_BUS = {
    no_esta_en_sonar: ["mal", "No está en Sonar"],
    sin_gps: ["mal", "No reporta GPS"],
    sin_sensor: ["mal", "Sensor sin datos"],
    sin_viajes: ["revisa", "Programado sin viajes"],
    no_contesto: ["revisa", "Sonar no contestó"],
    descansa: ["", "No programado"],
  };
  var AVISOS_BUS = ["no_esta_en_sonar", "sin_gps", "sin_sensor", "sin_viajes"];
  var REVISION_VIEJA_MS = 15 * 60 * 1000;   // hoy, si el programa no revisa hace esto, se avisa

  function conAviso(e) { return !!e && AVISOS_BUS.indexOf(e.estado) >= 0; }
  // Avisos que tuvo ese día y ya se arreglaron (el historial los guarda).
  function avisosPasados(e) {
    return (e && Array.isArray(e.historial) ? e.historial : []).filter(function (h) { return h && h.hasta; });
  }
  function tieneAvisos(e) { return conAviso(e) || avisosPasados(e).length > 0; }

  function porInterno(lista) {
    var salida = {};
    (lista || []).forEach(function (e) { salida[String(e.interno)] = e; });
    return salida;
  }

  // Lo que pasó en palabras, para la lista de avisos, la tarjeta del bus y el Excel.
  function textoAvisos(e) {
    var partes = [];
    if (conAviso(e) && e.aviso) partes.push(e.aviso);
    avisosPasados(e).forEach(function (h) {
      // el "(hace 70 min)" era de cuando se vio: ya no sirve
      partes.push("Tuvo: " + String(h.aviso || ESTADO_BUS[h.estado] && ESTADO_BUS[h.estado][1] || h.estado)
        .replace(/\s*\(hace [^)]*\)/, "").replace(/\.$/, "") +
        " (visto de " + hora(h.visto) + " a " + hora(h.hasta) + ").");
    });
    return partes.join(" ");
  }

  // Qué tiene ese grupo, en chips: lo más grave primero.
  function chipsEstado(r) {
    var chips = [];
    var eb = r.estadoBus && ESTADO_BUS[r.estadoBus.estado];
    if (eb) chips.push(chip(eb[0], eb[1]));
    else if (r.avisosBus) chips.push(chip("mal", r.avisosBus === 1 ? "1 bus con aviso" : r.avisosBus + " buses con aviso"));
    if (r.estadoBus && !conAviso(r.estadoBus) && avisosPasados(r.estadoBus).length) chips.push(chip("revisa", "Tuvo avisos"));
    if (r.sinInicio) chips.push(chip("mal", r.sinInicio === 1 ? "Sin inicio de labores" : r.sinInicio + " sin inicio de labores"));
    if (r.sonarOtro) chips.push(chip("revisa", "Sonar con otro conductor"));
    if (r.danos) chips.push(chip("revisa", r.danos === 1 ? "Daño por revisar" : r.danos + " daños por revisar"));
    if (r.noCuadran) chips.push(chip("mal", r.noCuadran === 1 ? "1 viaje no cuadra" : r.noCuadran + " viajes no cuadran"));
    if (r.cuentaMal) chips.push(chip("mal", r.cuentaMal === 1 ? "1 viaje con la cuenta mal" : r.cuentaMal + " viajes con la cuenta mal"));
    if (r.revisarCivica) chips.push(chip("revisa", "Cívica por revisar"));
    var faltas = [];
    if (r.faltaCivica) faltas.push("cívica " + r.faltaCivica);
    if (r.faltaPasajeros) faltas.push("pasajeros " + r.faltaPasajeros);
    if (r.faltaTiquetes) faltas.push("tiquetes " + r.faltaTiquetes);
    if (faltas.length) chips.push(chip("", "Falta " + faltas.join(" · ")));
    if (r.enCurso) chips.push(chip("info", "En camino"));
    if (!chips.length) chips.push(chip("ok", "Completa"));
    if (r.personalEmpresa) {
      chips.push(chip("personal", "Personal de la empresa " + r.personalEmpresa +
        (r.personalSinViaje ? " (" + r.personalSinViaje + " sin viaje)" : "")));
    }
    return '<div class="chips">' + chips.join("") + "</div>";
  }

  // Para ordenar por estado: lo más grave arriba.
  function gravedad(r) {
    var avisos = conAviso(r.estadoBus) ? 1 : r.avisosBus;
    return avisos * 10000 + r.danos * 1000 + n(r.sinInicio) * 500 + (r.noCuadran + r.cuentaMal) * 100 + r.revisarCivica * 10 +
      (r.faltaCivica + r.faltaPasajeros + r.faltaTiquetes);
  }

  function celdaDif(r) {
    if (!r.comparados) return '<td class="n">—</td>';
    return '<td class="n"><span class="' + claseDif(r.difPlata) + '">' + pesosDif(r.difPlata) + "</span>" +
      '<span class="menor">' + numDif(r.dif) + " pas.</span></td>";
  }

  function celdasNumeros(r) {
    return '<td class="n">' + r.viajes + (r.sd ? '<span class="menor">' + r.sd + " sin despacho</span>" : "") + "</td>" +
      '<td class="n">' + r.sensor + '<span class="menor">subieron ' + r.subidas + "</span></td>" +
      '<td class="n">' + pesos(r.plataSensor) + "</td>" +
      '<td class="n">' + (r.escribio ? r.conductor : "—") +
        (r.faltaPasajeros ? '<span class="menor">falta en ' + r.faltaPasajeros + "</span>" : "") + "</td>" +
      '<td class="n">' + (r.escribio ? pesos(r.plataConductor) : "—") +
        (r.conReparto ? '<span class="menor">efectivo ' + pesos(r.enEfectivo) + "</span>" : "") + "</td>" +
      celdaDif(r) +
      '<td class="n">' + r.civicas + "</td>" +
      '<td class="n">' + r.tiquetes + "</td>";
  }

  function totalesHtml(r, extra) {
    function caja(titulo, grande, chico, tono) {
      return '<div class="total"' + (tono ? ' data-tono="' + tono + '"' : "") + "><span>" + titulo + "</span><strong>" + grande + "</strong>" +
        (chico ? "<small>" + chico + "</small>" : "") + "</div>";
    }
    return (extra || "") +
      caja("Viajes", r.viajes, r.sd ? r.sd + " sin despacho" : "todos con despacho") +
      caja("Según el sensor", pesos(r.plataSensor), r.sensor + " pasajeros") +
      caja("Según los conductores", r.escribio ? pesos(r.plataConductor) : "—",
        r.escribio ? r.conductor + " pasajeros" + (r.faltaPasajeros ? " · faltan " + r.faltaPasajeros + " viajes" : "") : "todavía no han escrito") +
      caja("Efectivo según los conductores", r.conReparto ? pesos(r.enEfectivo) : "—", textoRepartoTotal(r),
        r.cuentaMal ? "revisa" : "") +
      caja("Diferencia", r.comparados ? pesosDif(r.difPlata) : "—",
        r.comparados ? numDif(r.dif) + " pasajeros · " + (r.noCuadran === 1 ? "1 viaje no cuadra" : r.noCuadran + " viajes no cuadran") : "sin viajes para comparar",
        !r.comparados ? "" : r.difPlata < 0 ? "mal" : r.difPlata > 0 ? "revisa" : "bien") +
      caja("Cívicas", r.civicas, r.faltaCivica ? "falta la lectura en " + r.faltaCivica : "todas leídas") +
      caja("Tiquetes", r.tiquetes, r.faltaTiquetes ? "faltan en " + r.faltaTiquetes + " viajes" : "todos escritos");
  }

  // Debajo del efectivo: "tiquetes $340.000 · cívica $20.000", y lo que todavía no se sabe.
  function textoRepartoTotal(r) {
    if (!r.conReparto) return r.escribio ? "faltan los tiquetes para repartir" : "todavía no han escrito";
    return "tiquetes " + pesos(r.enTiquetes) + " · cívica " + pesos(r.enCivica) +
      (r.porSeparar ? " · " + pesos(r.porSeparar) + " cívica o efectivo, sin separar (faltan lecturas de la cívica)" : "") +
      (r.sinRepartir ? " · " + pesos(r.sinRepartir) + " sin repartir (faltan tiquetes)" : "") +
      (r.cuentaMal ? " · " + (r.cuentaMal === 1 ? "1 viaje" : r.cuentaMal + " viajes") + " con la cuenta mal" : "");
  }

  function thOrden(campo, titulo, orden, num) {
    var sort = orden && orden.campo === campo ? (orden.desc ? "descending" : "ascending") : "none";
    return '<th data-orden="' + campo + '" aria-sort="' + sort + '"' + (num ? ' class="n"' : "") + ">" + titulo + "</th>";
  }

  var VALOR_ORDEN = {
    clave: function (r) { return r.clave; },
    conductor: function (r) { return (r.conductores[0] || "").toLowerCase(); },
    viajes: function (r) { return r.viajes; },
    sensor: function (r) { return r.sensor; },
    plataSensor: function (r) { return r.plataSensor; },
    conductorP: function (r) { return r.escribio ? r.conductor : -1; },
    plataConductor: function (r) { return r.escribio ? r.plataConductor : -1; },
    difPlata: function (r) { return r.comparados ? r.difPlata : 0; },
    civicas: function (r) { return r.civicas; },
    tiquetes: function (r) { return r.tiquetes; },
    estado: gravedad,
  };

  function ordenar(lista, orden, claveEsInterno) {
    var valor = VALOR_ORDEN[orden.campo] || VALOR_ORDEN.clave;
    var signo = orden.desc ? -1 : 1;
    return lista.slice().sort(function (a, b) {
      if (orden.campo === "clave" || orden.campo === "interno") {
        return signo * (claveEsInterno ? compararInternos(a.clave, b.clave) : compararBases(a.clave, b.clave));
      }
      var x = valor(a), y = valor(b);
      if (x < y) return -signo;
      if (x > y) return signo;
      return compararInternos(a.clave, b.clave);
    });
  }

  function cambiarOrden(orden, campo) {
    if (orden.campo === campo) {
      orden.desc = !orden.desc;
      return;
    }
    orden.campo = campo;
    // Los números empiezan por el más grande; la diferencia, por la que más falta (la más negativa).
    orden.desc = ["clave", "conductor", "difPlata"].indexOf(campo) < 0;
  }

  // ================================================================ DÍA: todos los buses
  function abrirDia(fecha) {
    var d = state.dia;
    ponerFechaDia(fecha);
    $("diaFecha").value = fecha;
    $("diaSub").textContent = fechaLarga(fecha) + " · " + textoCorte() + (fecha === diaDeHoy() ? " · hoy" : "");
    actualizarPestanas();
    pintarDia();
    if (!d.filas && !d.cargando) cargarDia();
  }

  // El Día y Por base miran el mismo día con los mismos datos: cambiar la fecha en uno la cambia en el otro.
  function ponerFechaDia(fecha) {
    var d = state.dia;
    if (d.fecha !== fecha) {
      d.fecha = fecha;
      d.filas = null;
      d.error = null;
    }
  }

  function pintarVistaDelDia() {
    if (state.vista === "bases") pintarPorBase();
    else pintarDia();
  }

  async function cargarDia(sola) {
    var d = state.dia, fecha = d.fecha;
    var listo = sola ? sinCarga : empezarCarga("Trayendo las tarjetas del " + fechaLarga(fecha).toLowerCase() + "…");
    d.cargando = true;
    $("diaActualizar").disabled = $("basesActualizar").disabled = true;
    if (!d.filas) pintarVistaDelDia();
    try {
      // Si la programación o el estado de los buses no se pueden leer, el día sale igual, sin eso.
      var bases = traerBases(fecha, fecha).catch(function () { return null; });
      var estados = traerTodo(function () {
        return client.from("tarjeta_buses_dia").select(CAMPOS_ESTADO_BUS).eq("dia", fecha).order("interno");
      }).catch(function () { return null; });
      var asistencia = traerAsistencia(fecha, true).catch(function () { return null; });
      var programacion = traerProgramacion(fecha).catch(function () { return null; });
      var listaPersonal = traerListaPersonal().catch(function () { return null; });
      var alistamientos = traerAlistamientos(fecha, true).catch(function () { return null; });
      var personal = state.v10 ? traerTodo(function () {
        return client.from("v_personal_viajes").select("id_local,interno,clave").eq("dia", fecha).order("leido_en").order("id_local");
      }).catch(function () { return null; }) : Promise.resolve(null);
      var filas = await traerTodo(function () {
        return client.from("v_tarjeta_viajes").select(CAMPOS_VIAJE).eq("dia", fecha)
          .order("interno").order("hora_salida").order("clave");
      });
      var porBus = await bases;
      var lista = await estados;
      var registros = await personal;
      var marcas = await asistencia;
      var turnos = await programacion;
      var personalLista = await listaPersonal;
      var alist = await alistamientos;
      if (d.fecha !== fecha) return;
      d.alist = alist && !alist.sinFuncion ? alist : null;
      d.asistencia = marcas;
      d.programacion = turnos;
      d.listaPersonal = personalLista;
      d.horas = horasDe(filas);
      d.personal = registros ? personalPorBus(registros) : null;
      ponerBases(filas, porBus);
      d.conBases = !!porBus;
      d.porBus = porBus;
      d.estados = lista ? porInterno(lista) : null;
      // Los buses que el programa revisó y no tienen viajes también van en la lista: así salen los 51.
      var conViajes = {};
      filas.forEach(function (f) { conViajes[f.interno] = true; });
      d.sinViajes = (lista || []).filter(function (e) { return !conViajes[e.interno]; }).map(function (e) {
        return { interno: String(e.interno), placa: e.placa || "", dia: fecha };
      });
      ponerBases(d.sinViajes, porBus);
      d.filas = filas;
      d.error = null;
      d.cargadoEn = Date.now();
    } catch (err) {
      if (d.fecha === fecha) d.error = err;
    } finally {
      listo();
      d.cargando = false;
      $("diaActualizar").disabled = $("basesActualizar").disabled = false;
      if ((state.vista === "dia" || state.vista === "bases") && d.fecha === fecha) pintarVistaDelDia();
      // si mientras traía se cambió de día, ahora trae ese (antes se quedaba en "Trayendo…")
      if (d.fecha !== fecha && !d.filas && (state.vista === "dia" || state.vista === "bases")) cargarDia(sola);
    }
  }

  // El personal de la empresa que leyó el código de cada bus ese día, con y sin viaje (v_personal_viajes).
  // Sin viaje = el bus no iba en un viaje (estaba parqueado entre dos): no suma a los pasajeros, pero la
  // novedad tiene que verse. Pedido del usuario el 20-oct-2026.
  function personalPorBus(registros) {
    var por = {};
    registros.forEach(function (p) {
      var x = por[String(p.interno)] || (por[String(p.interno)] = { total: 0, sinViaje: 0 });
      x.total++;
      if (!p.clave) x.sinViaje++;
    });
    return por;
  }

  // Si se pudo leer v_personal_viajes manda ella (trae también los sin viaje); si no, queda lo de los viajes.
  function ponerPersonal(buses, d) {
    if (!d.personal) return;
    buses.forEach(function (r) {
      var x = d.personal[r.clave];
      r.personalEmpresa = x ? x.total : 0;
      r.personalSinViaje = x ? x.sinViaje : 0;
    });
  }

  // ================================================================ INICIO DE LABORES (asistencias)
  // Pedido del usuario el 20-oct-2026: saber si el conductor de cada bus hizo el inicio de labores, es decir, la
  // ENTRADA en asistencias (desde su celular en el portal, o en la oficina). Se busca por el nombre que trae Sonar
  // contra la lista del personal (colaboradores); si no es idéntico, el nombre con más palabras iguales (al menos 3),
  // y si empatan, el que reportó ese bus. El 19-oct dio 90 de 90 conductores (81 idénticos y 9 parecidos).
  // Cuentan las marcas del día y las del día siguiente antes de la hora de corte (el día va de 2:30 a 2:30).
  var ORIGEN_MARCA = { movil: "celular", movil_sin_foto: "celular", admin_form: "oficina", web: "web", cierre_declarado: "declarada" };
  var asistenciaGuardada = {};                // fecha -> { t, promesa }
  function normNombre(s) {
    return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase()
      .replace(/[^A-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  }
  function horaCorte() {
    function dos(x) { return (x < 10 ? "0" : "") + x; }
    return dos(Math.floor(CORTE_MIN / 60)) + ":" + dos(CORTE_MIN % 60);
  }

  function traerAsistencia(fecha, fresca) {
    var g = asistenciaGuardada[fecha];
    if (g && !fresca && Date.now() - g.t < (fecha === diaDeHoy() ? cfg.REFRESCO_MS || 120000 : 30 * 60 * 1000)) return g.promesa;
    var manana = sumarDias(fecha, 1), corte = horaCorte();
    var promesa = traerTodo(function () {
      return client.from("asistencias").select("id,sentido,origen,vehiculo_reporte,fecha,hora,colaboradores(nombre)")
        .gte("fecha", fecha).lte("fecha", manana).order("fecha").order("hora").order("id");
    }).then(function (filas) {
      var personas = {};
      filas.forEach(function (m) {
        if (m.fecha === manana && String(m.hora) >= corte) return;
        var nombre = normNombre(m.colaboradores && m.colaboradores.nombre);
        if (!nombre) return;
        var p = personas[nombre] || (personas[nombre] = { entrada: null, salida: null, buses: {} });
        var bus = (String(m.vehiculo_reporte || "").match(/^\s*(\d+)/) || [])[1];
        if (bus) p.buses[bus] = true;
        if (m.sentido === "entrada" && !p.entrada) p.entrada = m;
        else if (m.sentido === "salida" && p.entrada) p.salida = m;        // la última después de la entrada
      });
      return { personas: personas, nombres: Object.keys(personas) };
    });
    asistenciaGuardada[fecha] = { t: Date.now(), promesa: promesa };
    promesa.catch(function () { if (asistenciaGuardada[fecha] && asistenciaGuardada[fecha].promesa === promesa) delete asistenciaGuardada[fecha]; });
    return promesa;
  }

  // El nombre de la lista que corresponde a ese: el idéntico o, si no hay, el de más palabras iguales (al menos 3,
  // o todas si alguno tiene menos); si empatan, el que cumple `prefiere`.
  function mejorNombre(nombre, mapa, prefiere) {
    var n = normNombre(nombre);
    if (!n || !mapa) return null;
    if (mapa[n]) return n;
    var palabras = n.split(" "), puntos = 0, empate = [];
    Object.keys(mapa).forEach(function (k) {
      var otras = k.split(" ");
      var iguales = palabras.filter(function (x) { return otras.indexOf(x) >= 0; }).length;
      if (iguales < Math.min(3, palabras.length, otras.length)) return;
      if (iguales > puntos) { puntos = iguales; empate = [k]; }
      else if (iguales === puntos) empate.push(k);
    });
    if (empate.length > 1 && prefiere) {
      var mejores = empate.filter(prefiere);
      if (mejores.length) empate = mejores;
    }
    return empate[0] || null;
  }
  function mismaPersona(a, b) {
    var x = {};
    x[normNombre(b)] = true;
    return !!mejorNombre(a, x);
  }

  // Las marcas del conductor (por su nombre): { entrada, salida } o null si no está en la asistencia del día.
  function marcasDe(asis, conductor, interno) {
    if (!asis || !conductor) return null;
    var k = mejorNombre(conductor, asis.personas, function (x) { return interno && asis.personas[x].buses[String(interno)]; });
    return k ? asis.personas[k] : null;
  }

  // ---- la programación del día (v_programacion_turnos): quién debe manejar cada bus, en qué turno y de qué base
  var programacionGuardada = {};              // fecha -> { t, promesa }
  function traerProgramacion(fecha) {
    var g = programacionGuardada[fecha];
    if (g && Date.now() - g.t < 10 * 60 * 1000) return g.promesa;
    var promesa = traerTodo(function () {
      return client.from("v_programacion_turnos").select("vehiculo,turno,nombre_programacion,hora_entrada,hora_salida,base,puesto")
        .eq("fecha", fecha).order("vehiculo").order("turno");
    }).then(function (filas) {
      var porBus = {};
      var lista = filas.filter(function (x) { return x.nombre_programacion && x.vehiculo != null; }).map(function (x) {
        var t = { bus: String(x.vehiculo).trim(), turno: x.turno, nombre: x.nombre_programacion,
          entra: String(x.hora_entrada || "").slice(0, 5), sale: String(x.hora_salida || "").slice(0, 5),
          base: x.base ? nombreBase(x.base) : SIN_BASE, puesto: x.puesto || "" };
        (porBus[t.bus] || (porBus[t.bus] = [])).push(t);
        return t;
      });
      return { lista: lista, porBus: porBus };
    });
    programacionGuardada[fecha] = { t: Date.now(), promesa: promesa };
    promesa.catch(function () { if (programacionGuardada[fecha] && programacionGuardada[fecha].promesa === promesa) delete programacionGuardada[fecha]; });
    return promesa;
  }

  function minutosDe(hhmm) { var p = String(hhmm || "").split(":"); return Number(p[0]) * 60 + Number(p[1] || 0); }

  // El turno programado de ese bus a esa hora: el que la contiene (desde una hora antes de entrar hasta la salida)
  // o, si ninguno, el más cercano.
  function turnoA(prog, bus, hhmm) {
    var turnos = prog && prog.porBus[String(bus)] || [];
    if (!turnos.length || !hhmm) return null;
    var mejor = null, lejos = Infinity;
    turnos.forEach(function (t) {
      var a = minutosDe(t.entra) - 60, b = minutosDe(t.sale);
      if (b <= a + 60) b += 24 * 60;                       // sale después de medianoche
      [minutosDe(hhmm), minutosDe(hhmm) + 24 * 60].forEach(function (m) {
        var dist = m < a ? a - m : m > b ? m - b : 0;
        if (dist < lejos) { lejos = dist; mejor = t; }
      });
    });
    return mejor;
  }

  // ---- la lista del personal (colaboradores): si el conductor está en ella y, solo para las cuentas que pueden
  // corregir, su cédula. Un conductor que no está en la lista no puede marcar la asistencia (el 15-oct, 2 programados).
  var listaGuardada = null;                   // { t, revisor, promesa de {nombre: { dni, vinculado }} }
  function traerListaPersonal() {
    if (listaGuardada && listaGuardada.revisor === state.revisor && Date.now() - listaGuardada.t < 30 * 60 * 1000) return listaGuardada.promesa;
    var campos = "id,nombre,estado" + (state.revisor ? ",dni" : "");
    var promesa = traerTodo(function () { return client.from("colaboradores").select(campos).order("id"); })
      .then(function (filas) {
        var mapa = {};
        // primero los vinculados; un nombre repetido con cédulas distintas no muestra cédula
        [true, false].forEach(function (vinculados) {
          filas.forEach(function (c) {
            if ((String(c.estado || "").toLowerCase() === "vinculado") !== vinculados) return;
            var k = normNombre(c.nombre), dni = String(c.dni || "").trim();
            if (!k) return;
            if (!mapa[k]) mapa[k] = { dni: dni, vinculado: vinculados };
            else if (mapa[k].vinculado === vinculados && mapa[k].dni !== dni) mapa[k].dni = "?";
          });
        });
        return mapa;
      });
    listaGuardada = { t: Date.now(), revisor: state.revisor, promesa: promesa };
    promesa.catch(function () { if (listaGuardada && listaGuardada.promesa === promesa) listaGuardada = null; });
    return promesa;
  }
  // Lo que va después de "Sin inicio de labores": la cédula (si la cuenta puede corregir) o que no está en la lista.
  function extraSinInicio(lista, nombre) {
    if (!lista) return "";
    var k = mejorNombre(nombre, lista);
    if (!k) return "no está en la lista del personal";
    var dni = lista[k].dni;
    return dni && dni !== "?" ? "CC " + dni.replace(/\B(?=(\d{3})+(?!\d))/g, ".") : "";
  }

  // La hora del primer viaje de cada conductor en cada bus: "interno|conductor" -> "HH:MM".
  function horasDe(filas) {
    var horas = {};
    filas.forEach(function (f) {
      var k = f.interno + "|" + f.conductor;
      if (f.conductor && f.hora_salida && !horas[k]) horas[k] = hora(f.hora_salida);
    });
    return horas;
  }

  // Cómo está el inicio de labores de un conductor de Sonar en un bus (ctx: asistencia, programacion, horas):
  //   ok    = él hizo el inicio;
  //   otro  = él no marcó, pero a esa hora el bus está programado para otro conductor que sí lo hizo (Sonar trae el
  //           nombre que no es: el 20-oct el 756 salía con el conductor del turno 2 y manejaba el del turno 1);
  //   falta = no hay inicio de labores.
  function estadoInicio(ctx, conductor, interno) {
    var p = marcasDe(ctx.asistencia, conductor, interno);
    if (p && p.entrada) return { tipo: "ok", p: p };
    var t = turnoA(ctx.programacion, interno, (ctx.horas || {})[interno + "|" + conductor]);
    if (t && !mismaPersona(conductor, t.nombre)) {
      var q = marcasDe(ctx.asistencia, t.nombre, interno);
      if (q && q.entrada) return { tipo: "otro", turno: t, q: q };
    }
    return { tipo: "falta" };
  }

  // pares = [{ interno, conductor }]: cuenta los sin inicio y los que Sonar trae con otro nombre.
  function ponerInicio(r, ctx, pares) {
    r.sinInicio = r.sonarOtro = 0;
    if (!ctx.asistencia) return;
    pares.forEach(function (x) {
      var e = estadoInicio(ctx, x.conductor, x.interno);
      if (e.tipo === "falta") r.sinInicio++;
      else if (e.tipo === "otro") r.sonarOtro++;
    });
  }
  function paresDeBus(r) { return r.conductores.map(function (c) { return { interno: r.clave, conductor: c }; }); }
  function paresDeFilas(filas) {
    var vistos = {}, pares = [];
    filas.forEach(function (f) {
      var k = f.interno + "|" + f.conductor;
      if (f.conductor && !vistos[k]) { vistos[k] = true; pares.push({ interno: f.interno, conductor: f.conductor }); }
    });
    return pares;
  }

  function horaMarca(m) { return hora(m.fecha + "T" + String(m.hora).slice(0, 8) + "-05:00"); }
  function textoMarca(m) { return horaMarca(m) + (ORIGEN_MARCA[m.origen] ? " · " + ORIGEN_MARCA[m.origen] : ""); }
  function sinInicioHtml(ctx, nombre) {
    var extra = extraSinInicio(ctx.listaPersonal, nombre);
    return '<span class="inicio" data-falta>Sin inicio de labores' + (extra ? " · " + esc(extra) : "") + "</span>";
  }

  function lineaInicio(ctx, conductor, interno, conSalida) {
    var e = estadoInicio(ctx, conductor, interno);
    if (e.tipo === "ok") {
      return '<span class="inicio">Inicio ' + esc(textoMarca(e.p.entrada)) +
        (conSalida && e.p.salida ? " · salida " + esc(horaMarca(e.p.salida)) : "") + "</span>";
    }
    if (e.tipo === "otro") {
      return '<span class="inicio" data-otro>Sonar lo pone, pero el turno ' + esc(e.turno.turno) + " es de " +
        esc(capitalizar(e.turno.nombre)) + ": inicio " + esc(textoMarca(e.q.entrada)) + "</span>";
    }
    return sinInicioHtml(ctx, conductor);
  }

  function celdaConductores(r, ctx) {
    return r.conductores.map(function (c, i) {
      var nombre = esc(capitalizar(c));
      return (i ? '<span class="menor">y ' + nombre + "</span>" : nombre) + lineaInicio(ctx, c, r.clave, false);
    }).join("");
  }

  // El cuadro de arriba: cuántos conductores con viajes hicieron el inicio de labores (o lo hizo el programado de
  // ese turno, cuando Sonar trae otro nombre).
  function totalInicio(filas, ctx) {
    if (!ctx.asistencia) return "";
    var pares = paresDeFilas(filas), vistos = {}, total = 0, faltan = 0, otros = 0;
    pares.forEach(function (x) {
      if (vistos[x.conductor]) return;
      vistos[x.conductor] = true;
      total++;
      var e = estadoInicio(ctx, x.conductor, x.interno);
      if (e.tipo === "falta") faltan++;
      else if (e.tipo === "otro") otros++;
    });
    if (!total) return "";
    return '<div class="total" data-tono="' + (faltan ? "mal" : "bien") + '"><span>Inicio de labores</span><strong>' +
      (total - faltan) + " de " + total + "</strong><small>" +
      (faltan ? (faltan === 1 ? "1 conductor sin marcar" : faltan + " conductores sin marcar") : "todos los conductores marcaron") +
      (otros ? " · " + (otros === 1 ? "1 bus" : otros + " buses") + " con otro nombre en Sonar" : "") + "</small></div>";
  }

  // ---- Por base: los conductores programados de cada base, con su inicio de labores
  // Pedido del usuario el 20-oct-2026 ("nos podemos traer los conductores por base"): sale de la programación del
  // día. Si el turno todavía no empieza, lo dice; si en Sonar figura otro conductor en ese turno, también.
  function pintarConductoresBase(d) {
    var caja = $("basesConductores");
    if (!d.filas) { caja.innerHTML = ""; return; }
    if (!d.programacion || !d.asistencia) {
      caja.innerHTML = '<p class="nota">No se pudo leer la programación o la asistencia del día: sin eso no salen los conductores por base.</p>';
      return;
    }
    var ahora = d.fecha === diaDeHoy() ? minutosDe(fmtHora.format(new Date())) : null;
    var sonar = {};                              // bus -> [{ hora, conductor }]
    d.filas.forEach(function (f) {
      if (f.conductor && f.hora_salida) (sonar[f.interno] || (sonar[f.interno] = [])).push({ hora: hora(f.hora_salida), conductor: f.conductor });
    });
    var grupos = {};
    d.programacion.lista.forEach(function (t) {
      var p = marcasDe(d.asistencia, t.nombre, t.bus);
      var estado = p && p.entrada ? "ok" : ahora != null && ahora < minutosDe(t.entra) && minutosDe(t.entra) >= CORTE_MIN ? "luego" : "falta";
      var enTurno = (sonar[t.bus] || []).filter(function (v) { return turnoA(d.programacion, t.bus, v.hora) === t; });
      var otros = [];
      enTurno.forEach(function (v) { if (!mismaPersona(v.conductor, t.nombre)) agregarUnico(otros, v.conductor); });
      (grupos[t.base] || (grupos[t.base] = [])).push({ t: t, p: p, estado: estado, viajes: enTurno.length, otros: otros });
    });
    var bases = Object.keys(grupos).sort(compararBases);
    if (!bases.length) { caja.innerHTML = '<p class="nota">La programación de este día no tiene conductores.</p>'; return; }
    var ORDEN = { falta: 0, ok: 1, luego: 2 };
    caja.innerHTML = '<h2 class="seccion-titulo">Conductores por base</h2>' + bases.map(function (base) {
      var g = grupos[base].sort(function (a, b) {
        return ORDEN[a.estado] - ORDEN[b.estado] || compararInternos(a.t.bus, b.t.bus) || a.t.turno - b.t.turno;
      });
      var cuenta = { ok: 0, falta: 0, luego: 0 }, conOtro = 0;
      g.forEach(function (x) { cuenta[x.estado]++; if (x.otros.length) conOtro++; });
      return '<details class="conductores-base"' + (cuenta.falta ? " open" : "") + "><summary><b>" + esc(base) + "</b> · " +
        g.length + (g.length === 1 ? " programado" : " programados") + " · " + cuenta.ok + " con inicio" +
        (cuenta.falta ? ' · <span class="dif-mal">' + cuenta.falta + " sin inicio</span>" : "") +
        (cuenta.luego ? " · " + cuenta.luego + " entran más tarde" : "") +
        (conOtro ? ' · <span class="aviso-otro">' + (conOtro === 1 ? "1 turno" : conOtro + " turnos") + " con otro nombre en Sonar</span>" : "") + "</summary>" +
        '<div class="tabla-caja"><table class="tabla-conductores"><thead><tr><th>Bus</th><th>Turno</th><th>Conductor programado</th>' +
        "<th>Inicio de labores</th><th>En Sonar</th></tr></thead><tbody>" + g.map(function (x) {
          var t = x.t;
          var inicio = x.estado === "ok" ? '<span class="inicio">' + esc(textoMarca(x.p.entrada)) +
              (x.p.salida ? " · salida " + esc(horaMarca(x.p.salida)) : "") + "</span>"
            : x.estado === "luego" ? '<span class="menor">Entra a las ' + esc(t.entra) + "</span>"
            : sinInicioHtml(d, t.nombre);
          var enSonar = x.otros.length ? '<span class="inicio" data-otro>Figura ' + esc(x.otros.map(capitalizar).join(", ")) + "</span>"
            : x.viajes ? (x.viajes === 1 ? "1 viaje" : x.viajes + " viajes") : "—";
          return "<tr><td>" + '<a class="bus-num" href="#/bus/' + encodeURIComponent(t.bus) + "/" + d.fecha + '">' + esc(t.bus) + "</a></td>" +
            "<td>" + esc(t.turno) + '<span class="menor">' + esc(t.entra + "–" + t.sale) + "</span></td>" +
            "<td>" + esc(capitalizar(t.nombre)) + (t.puesto ? '<span class="menor">' + esc(capitalizar(t.puesto)) + "</span>" : "") + "</td>" +
            "<td>" + inicio + "</td><td>" + enSonar + "</td></tr>";
        }).join("") + "</tbody></table></div></details>";
    }).join("") +
    '<p class="pie">De la programación del día. Inicio de labores = la entrada en la asistencia (celular u oficina), buscada por el nombre.' +
      " Si el conductor no está en la lista del personal, no puede marcar." +
      (state.revisor ? " La cédula sale solo a las cuentas que pueden corregir." : "") +
      " \u201cEn Sonar\u201d dice cuántos viajes hizo el bus en ese turno y si Sonar los tiene a nombre de otro conductor.</p>";
  }

  function pasaFiltro(r, d) {
    var f = d.filtro;
    if (f === "no_cuadra" && !r.noCuadran) return false;
    if (f === "revisar" && !(r.danos || r.revisarCivica)) return false;
    if (f === "falta" && !r.sinLlenar) return false;
    if (f === "sin_despacho" && !r.sd) return false;
    if (f === "personal" && !r.personalEmpresa) return false;
    if (f === "sin_inicio" && !r.sinInicio) return false;
    if (f === "sin_alistamiento" && !(r.alist && (r.alist.tipo === "salio" || r.alist.tipo === "falta"))) return false;
    if (f === "aviso" && !tieneAvisos(r.estadoBus)) return false;
    if (d.ruta && r.rutas.indexOf(d.ruta) < 0) return false;
    var q = d.buscar.trim().toLowerCase();
    if (q) {
      var texto = [r.clave, r.placa].concat(r.conductores, r.bases).join(" ").toLowerCase();
      if (texto.indexOf(q) < 0) return false;
    }
    return true;
  }

  function pintarDia() {
    var d = state.dia;
    var tabla = $("diaTabla");
    var totales = $("diaTotales");
    $("diaExcel").disabled = !(d.filas && d.filas.length) || !!d.armandoExcel;
    if (!d.filas) {
      totales.innerHTML = "";
      $("diaAvisos").innerHTML = "";
      $("diaSinLlenar").innerHTML = "";
      tabla.innerHTML = d.error ? cajaError("No se pudo traer el día: " + textoError(d.error), "recargar-dia")
        : '<p class="cargando">Trayendo las tarjetas del día…</p>';
      $("diaPie").textContent = "";
      return;
    }
    // La base escogida: los totales de arriba y la lista son solo de esa base.
    var selBase = $("diaBase");
    selBase.hidden = !d.conBases;
    var base = d.conBases ? opcionesBases(selBase, d.filas.concat(d.sinViajes || []), d.base) : "";
    var filas = base ? d.filas.filter(function (f) { return f.base === base; }) : d.filas;

    var buses = resumir(filas, function (f) { return f.interno; });
    (d.sinViajes || []).forEach(function (e) {
      if (base && e.base !== base) return;
      var r = nuevoResumen(e.interno);
      r.placa = e.placa;
      agregarUnico(r.bases, e.base);
      buses.push(r);
    });
    buses.forEach(function (r) { r.estadoBus = d.estados ? d.estados[r.clave] || null : null; });
    ponerPersonal(buses, d);
    buses.forEach(function (r) { ponerInicio(r, d, paresDeBus(r)); });
    // El alistamiento de cada bus (sql v16): si salió sin él lo dice en rojo.
    buses.forEach(function (r) { r.alist = d.alist ? estadoAlist(alistDe(d.alist, r.clave, r.placa), primerDespacho(filas, r.clave), d.fecha) : null; });
    pintarAvisos(d, buses, base);
    pintarSinLlenar(d, filas, base);
    var todo = nuevoResumen("todo");
    filas.forEach(function (f) { sumarViaje(todo, f); });
    var conProblemas = buses.filter(function (r) { return r.danos || r.noCuadran || r.revisarCivica; }).length;
    var avisan = buses.filter(function (r) { return conAviso(r.estadoBus); }).length;
    totales.innerHTML = totalesHtml(todo,
      '<div class="total"' + (avisan ? ' data-tono="mal"' : "") + "><span>" + (base ? "Buses · " + esc(base) : "Buses") + "</span><strong>" +
        buses.length + "</strong><small>" + (avisan ? (avisan === 1 ? "1 con aviso" : avisan + " con aviso") + " · " : "") +
        (conProblemas ? conProblemas + " para revisar" : "ninguno para revisar") + "</small></div>" + totalInicio(filas, d) + totalAlist(buses));

    // Las rutas del día, para el filtro
    var nombres = {};
    d.filas.forEach(function (f) { if (f.ruta) nombres[f.ruta] = rutaLegible(f.itinerario) || "Ruta " + f.ruta; });
    var sel = $("diaRuta");
    var elegida = d.ruta;
    sel.innerHTML = '<option value="">Todas las rutas</option>' + Object.keys(nombres).sort().map(function (k) {
      return '<option value="' + esc(k) + '">' + esc(k + " · " + nombres[k]) + "</option>";
    }).join("");
    sel.value = nombres[elegida] ? elegida : "";
    d.ruta = sel.value;

    var visibles = ordenar(buses.filter(function (r) { return pasaFiltro(r, d); }), d.orden, true);
    var o = d.orden;
    var html = "<table><thead><tr>" +
      thOrden("clave", "Bus", o) + thOrden("conductor", "Conductor", o) + (d.alist ? "<th>Alistamiento</th>" : "") +
      thOrden("viajes", "Viajes", o, true) +
      thOrden("sensor", "Sensor", o, true) + thOrden("plataSensor", "$ Sensor", o, true) +
      thOrden("conductorP", "Conductor dice", o, true) + thOrden("plataConductor", "$ Conductor", o, true) +
      thOrden("difPlata", "Diferencia", o, true) + thOrden("civicas", "Cívicas", o, true) +
      thOrden("tiquetes", "Tiquetes", o, true) + thOrden("estado", "Estado", o) +
      "</tr></thead><tbody>";
    if (!visibles.length) {
      html += '<tr><td colspan="' + (d.alist ? 12 : 11) + '" class="vacio">' +
        (buses.length ? "Ningún bus con ese filtro." : "Todavía no hay tarjetas este día. Aparecen cuando el programa del servidor las publica.") +
        "</td></tr>";
    }
    visibles.forEach(function (r) {
      var otros = !d.asistencia && r.conductores.length > 1 ? '<span class="menor">y ' + esc(capitalizar(r.conductores.slice(1).join(", "))) + "</span>" : "";
      html += '<tr class="fila-link" tabindex="0" data-bus="' + esc(r.clave) + '">' +
        '<td><span class="bus-num">' + esc(r.clave) + '</span><span class="menor">' + esc(r.placa) + "</span>" +
          (d.conBases && !base ? '<span class="menor">' + esc(r.bases.join(", ")) + "</span>" : "") + "</td>" +
        "<td>" + (d.asistencia && r.conductores.length ? celdaConductores(r, d) : esc(capitalizar(r.conductores[0] || "—")) + otros) + "</td>" +
        (d.alist ? '<td class="alist-celda">' + celdaAlist(r.alist) + "</td>" : "") +
        celdasNumeros(r) +
        "<td>" + chipsEstado(r) + "</td></tr>";
    });
    html += "</tbody>";
    if (visibles.length > 1) {
      var suma = nuevoResumen("suma");
      d.filas.forEach(function (f) {
        if (visibles.some(function (r) { return r.clave === f.interno; })) sumarViaje(suma, f);
      });
      html += '<tfoot><tr><td colspan="' + (d.alist ? 3 : 2) + '">' + visibles.length + " buses</td>" + celdasNumeros(suma) + "<td></td></tr></tfoot>";
    }
    html += "</table>";
    tabla.innerHTML = html;
    $("diaPie").textContent = d.cargadoEn ? "Actualizado a las " + fmtHora.format(new Date(d.cargadoEn)) +
      ". Diferencia = lo que dice el conductor menos lo del sensor, solo en los viajes que ya llegaron." +
      (d.asistencia ? " Inicio de labores = la entrada en la asistencia (celular u oficina), buscada por el nombre del conductor." : "") +
      (d.alist ? " Alistamiento = la revisión diaria del bus (SICOV); salió sin alistamiento = el primer despacho fue antes de tenerlo." : "") +
      (d.conBases ? " La base es la de la programación del día." : " No se pudo leer la programación: sin las bases.") : "";
  }

  // ================================================================ POR BASE: los totales de cada base en el día
  // Pedido del usuario el 20-oct-2026: la tabla de las bases arriba, aparte, sin meterse en el Día, que es el
  // viaje a viaje de los buses en tiempo real.
  function abrirBases(fecha) {
    var d = state.dia;
    ponerFechaDia(fecha);
    $("basesFecha").value = fecha;
    $("basesSub").textContent = fechaLarga(fecha) + " · " + textoCorte() + (fecha === diaDeHoy() ? " · hoy" : "");
    actualizarPestanas();
    pintarPorBase();
    if (!d.filas && !d.cargando) cargarDia();
  }

  function pintarPorBase() {
    var d = state.dia;
    var caja = $("diaBases");
    if (!d.filas) {
      caja.innerHTML = d.error ? cajaError("No se pudo traer el día: " + textoError(d.error), "recargar-dia")
        : '<p class="cargando">Trayendo las tarjetas del día…</p>';
      $("basesPie").textContent = "";
      $("basesConductores").innerHTML = "";
      return;
    }
    if (!d.conBases) {
      caja.innerHTML = cajaError("No se pudo leer la programación del día: sin ella no se sabe la base de cada bus.", "recargar-dia");
    } else {
      pintarBases(d, d.base);
      if (!caja.innerHTML) caja.innerHTML = '<p class="vacio">Todavía no hay tarjetas este día. Aparecen cuando el programa del servidor las publica.</p>';
    }
    pintarConductoresBase(d);
    $("basesPie").textContent = d.cargadoEn ? "Actualizado a las " + fmtHora.format(new Date(d.cargadoEn)) +
      ". Toque una base para ver sus buses en el Día; “Todas las bases” los muestra todos." +
      " Diferencia = lo que dice el conductor menos lo del sensor, solo en los viajes que ya llegaron." : "";
  }

  // Un renglón por base con sus totales; tocarlo abre el Día solo con esa base (el pie, con todas).
  function pintarBases(d, base) {
    var caja = $("diaBases");
    var sinViajes = d.sinViajes || [];
    if (!d.conBases || !(d.filas.length || sinViajes.length)) {
      caja.innerHTML = "";
      return;
    }
    var bases = resumir(d.filas, function (f) { return f.base; });
    var todas = nuevoResumen("todas");
    d.filas.forEach(function (f) { sumarViaje(todas, f); });
    // los buses sin viajes también cuentan en su base
    sinViajes.forEach(function (e) {
      var r = bases.filter(function (x) { return x.clave === e.base; })[0];
      if (!r) bases.push(r = nuevoResumen(e.base));
      agregarUnico(r.buses, e.interno);
      agregarUnico(todas.buses, e.interno);
    });
    bases.sort(function (a, b) { return compararBases(a.clave, b.clave); });
    bases.forEach(function (r) {
      r.avisosBus = r.buses.filter(function (i) { return conAviso(d.estados && d.estados[i]); }).length;
      ponerInicio(r, d, paresDeFilas(d.filas.filter(function (f) { return f.base === r.clave; })));
      if (d.personal) {
        r.personalEmpresa = r.personalSinViaje = 0;
        r.buses.forEach(function (i) {
          var x = d.personal[i];
          if (x) { r.personalEmpresa += x.total; r.personalSinViaje += x.sinViaje; }
        });
      }
    });
    function renglon(r, valor, etiqueta, enPie) {
      var elegido = valor === base;
      return '<tr class="fila-link' + (elegido ? " elegida" : "") + '" tabindex="0" data-base="' + esc(valor) + '" aria-selected="' + elegido + '">' +
        "<td><strong>" + esc(etiqueta) + "</strong></td>" +
        '<td class="n">' + r.buses.length + "</td>" + celdasNumeros(r) + (enPie ? "<td></td>" : "<td>" + chipsEstado(r) + "</td>") + "</tr>";
    }
    caja.innerHTML = '<div class="tabla-caja"><table class="tabla-bases"><thead><tr>' +
      "<th>Base</th><th class=\"n\">Buses</th><th class=\"n\">Viajes</th><th class=\"n\">Sensor</th><th class=\"n\">$ Sensor</th>" +
      '<th class="n">Conductor dice</th><th class="n">$ Conductor</th><th class="n">Diferencia</th><th class="n">Cívicas</th>' +
      '<th class="n">Tiquetes</th><th>Estado</th></tr></thead><tbody>' +
      bases.map(function (r) { return renglon(r, r.clave, r.clave); }).join("") +
      "</tbody><tfoot>" + renglon(todas, "", "Todas las bases", true) + "</tfoot></table></div>";
  }

  // Los buses que dejaron de reportar (o que tuvieron un aviso ese día), y si el programa sigue revisando.
  function pintarAvisos(d, buses, base) {
    var caja = $("diaAvisos");
    if (!d.estados) {
      caja.innerHTML = '<p class="nota-avisos">Todavía no se ve si algún bus dejó de reportar: falta correr la versión 6 del SQL ' +
        "y que el programa del servidor publique.</p>";
      return;
    }
    var revisados = Object.keys(d.estados).map(function (k) { return d.estados[k]; });
    if (!revisados.length) {
      caja.innerHTML = '<p class="nota-avisos">El programa todavía no ha revisado los buses de este día.</p>';
      return;
    }
    var ultima = revisados.reduce(function (m, e) { return Math.max(m, Date.parse(e.revisado_en || e.intento_en) || 0); }, 0);
    var esHoy = d.fecha === diaDeHoy();
    var viejo = esHoy && Date.now() - ultima > REVISION_VIEJA_MS;
    var conAvisos = ordenar(buses.filter(function (r) { return tieneAvisos(r.estadoBus); }), { campo: "estado", desc: true }, true);
    var html = '<div class="avisos-buses"' + (conAvisos.length || viejo ? ' data-tono="mal"' : ' data-tono="bien"') + ">" +
      '<div class="avisos-cabeza"><h2>' + (conAvisos.length
        ? (conAvisos.length === 1 ? "1 bus con aviso" : conAvisos.length + " buses con aviso")
        : "Todos los buses reportaron bien") + (base ? " · " + esc(base) : "") + "</h2>" +
      "<span>El programa revisó " + buses.length + (buses.length === 1 ? " bus" : " buses") +
        (ultima ? (esHoy ? " a las " : " por última vez el ") + esc(esHoy ? fmtHora.format(new Date(ultima)) : momento(new Date(ultima).toISOString())) : "") +
        "</span></div>";
    if (viejo) {
      html += '<p class="aviso-programa">El programa no revisa los buses desde las ' + esc(fmtHora.format(new Date(ultima))) +
        ". Puede estar apagado o sin internet: lo de hoy puede estar incompleto.</p>";
    }
    if (conAvisos.length) {
      html += '<ul class="lista-avisos">' + conAvisos.map(function (r) {
        var eb = ESTADO_BUS[r.estadoBus.estado];
        return '<li><a class="bus-num" href="#/bus/' + encodeURIComponent(r.clave) + "/" + d.fecha + '">' + esc(r.clave) + "</a>" +
          (conAviso(r.estadoBus) && eb ? chip(eb[0], eb[1]) : chip("revisa", "Tuvo avisos")) +
          "<span>" + esc(textoAvisos(r.estadoBus)) + "</span></li>";
      }).join("") + "</ul>";
    }
    caja.innerHTML = html + "</div>";
  }

  // Qué buses tienen viajes que ya llegaron y el conductor no llenó en el portal (cívica, pasajeros o
  // tiquetes), y de quién son: pedido del usuario el 20-oct-2026 ("que identifique qué vehículos los
  // conductores no han llenado los viajes").
  function pintarSinLlenar(d, filas, base) {
    var caja = $("diaSinLlenar");
    var llegaron = filas.filter(function (f) { return f.estado_calculo !== "en_curso"; });
    if (!llegaron.length) {
      caja.innerHTML = "";
      return;
    }
    var porBus = {}, conductores = {}, total = 0;
    llegaron.forEach(function (f) {
      var b = porBus[f.interno] || (porBus[f.interno] = { interno: f.interno, viajes: 0, sinLlenar: 0, falta: {}, quienes: {} });
      b.viajes++;
      var falta = faltaEnViaje(f);
      if (!falta.length) return;
      total++;
      b.sinLlenar++;
      falta.forEach(function (x) { b.falta[x] = (b.falta[x] || 0) + 1; });
      var quien = capitalizar(f.conductor || "") || "Sin conductor";
      b.quienes[quien] = (b.quienes[quien] || 0) + 1;
      conductores[quien] = true;
    });
    var buses = Object.keys(porBus).map(function (k) { return porBus[k]; }).filter(function (b) { return b.sinLlenar; })
      .sort(function (a, b) { return b.sinLlenar - a.sinLlenar || compararInternos(a.interno, b.interno); });
    var deBase = base ? " · " + esc(base) : "";
    if (!buses.length) {
      caja.innerHTML = '<div class="avisos-buses" data-tono="bien"><div class="avisos-cabeza"><h2>Los conductores llenaron ' +
        "todos los viajes" + deBase + "</h2><span>" + llegaron.length + (llegaron.length === 1 ? " viaje" : " viajes") +
        " que ya llegaron, con la cívica, los pasajeros y los tiquetes</span></div></div>";
      return;
    }
    var nConductores = Object.keys(conductores).length;
    var PRIMEROS = 8;
    var mostrar = d.verTodosSinLlenar ? buses : buses.slice(0, PRIMEROS);
    caja.innerHTML = '<div class="avisos-buses sin-llenar" data-tono="revisa"><div class="avisos-cabeza"><h2>' +
      (buses.length === 1 ? "1 bus con viajes sin llenar" : buses.length + " buses con viajes sin llenar") + deBase + "</h2>" +
      "<span>" + total + " de " + llegaron.length + " viajes que ya llegaron no tienen todo lo que escribe el conductor · " +
      (nConductores === 1 ? "1 conductor" : nConductores + " conductores") + "</span></div>" +
      '<div class="tabla-caja"><table class="tabla-sin-llenar"><thead><tr><th>Bus</th><th>Conductor (viajes que le faltan)</th>' +
      '<th class="n">Sin llenar</th><th>Qué falta</th></tr></thead><tbody>' + mostrar.map(function (b) {
        var quienes = Object.keys(b.quienes).sort(function (x, y) { return b.quienes[y] - b.quienes[x] || x.localeCompare(y); })
          .map(function (q) { return esc(q) + " (" + b.quienes[q] + ")"; }).join(" · ");
        var falta = ["cívica", "pasajeros", "tiquetes"].filter(function (x) { return b.falta[x]; })
          .map(function (x) { return x + " " + b.falta[x]; }).join(" · ");
        return '<tr><td><a class="bus-num" href="#/bus/' + encodeURIComponent(b.interno) + "/" + d.fecha + '">' + esc(b.interno) + "</a></td>" +
          "<td>" + quienes + "</td>" +
          '<td class="n">' + b.sinLlenar + " de " + b.viajes + "</td>" +
          '<td class="falta">' + esc(falta) + "</td></tr>";
      }).join("") + "</tbody></table></div>" +
      '<div class="sin-llenar-pie">' +
        (buses.length > PRIMEROS ? '<button type="button" class="btn btn-sutil" data-accion="todos-sin-llenar">' +
          (d.verTodosSinLlenar ? "Ver solo los " + PRIMEROS + " primeros" : "Ver los " + buses.length + " buses") + "</button>" : "") +
        '<button type="button" class="btn btn-sutil" data-accion="ver-sin-llenar">Filtrar la lista de abajo</button>' +
        "<span>Primero los que más viajes tienen sin llenar. Los viajes en camino no cuentan.</span></div></div>";
  }

  function verSinLlenar() {
    state.dia.filtro = "falta";
    Array.prototype.forEach.call($("diaFiltros").querySelectorAll("[data-filtro]"), function (x) {
      x.setAttribute("aria-pressed", String(x.getAttribute("data-filtro") === "falta"));
    });
    pintarDia();
    $("diaTabla").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // ================================================================ LA TARJETA DE UN BUS
  function abrirBus(interno, fecha) {
    var b = state.bus;
    interno = interno ? String(interno).trim() : "";
    $("busFecha").value = fecha;
    llenarListaBuses(interno, fecha);
    $("busVolver").href = "#/dia/" + fecha;
    if (!interno) {
      b.interno = null;
      b.fecha = fecha;
      $("busTitulo").textContent = "Tarjeta del bus";
      $("busSub").textContent = "Escoja la base y el bus, y el día.";
      $("busCuerpo").innerHTML = '<p class="vacio">También puede abrirla desde la lista del día, tocando el bus.</p>';
      $("busExcel").disabled = $("busImprimir").disabled = true;
      return;
    }
    if (b.interno !== interno || b.fecha !== fecha) {
      b.interno = interno;
      b.fecha = fecha;
      b.filas = null;
      b.extra = {};
      b.historial = null;
      b.danos = [];
      b.diaManual = null;
      b.abiertos = {};
      b.error = null;
      b.base = "";
      b.estadoBus = null;
      b.alistDatos = b.alist = b.alistDetalle = null;
    }
    actualizarPestanas();
    pintarBus();
    if (!b.filas && !b.cargando) cargarBus();
  }

  // Las listas de la Tarjeta del bus: la base (se recuerda, como en el Día) y sus buses. Salen de la programación
  // de ese día y de los buses con viajes que ya trajo el Día; el bus abierto siempre está.
  function llenarListaBuses(interno, fecha) {
    var b = state.bus;
    b.listaFecha = fecha;
    pintarListaBuses(interno);
    traerProgramacion(fecha).then(function (prog) {
      if (b.listaFecha !== fecha) return;
      b.listaProg = prog;
      pintarListaBuses(b.interno || interno);
    }, function () {});
  }

  function busesDeLaLista(fecha) {
    var b = state.bus, buses = {};
    var prog = b.listaFecha === fecha ? b.listaProg : null;
    if (prog && prog.porBus) Object.keys(prog.porBus).forEach(function (k) { buses[k] = prog.porBus[k][0].base; });
    if (state.dia.fecha === fecha) {
      (state.dia.filas || []).concat(state.dia.sinViajes || []).forEach(function (f) { if (!buses[f.interno]) buses[f.interno] = f.base || SIN_BASE; });
    }
    return buses;
  }

  function pintarListaBuses(interno) {
    var b = state.bus, fecha = b.listaFecha;
    var buses = busesDeLaLista(fecha);
    if (interno && !buses[interno]) buses[interno] = b.base || SIN_BASE;
    var cuenta = {};
    Object.keys(buses).forEach(function (k) { cuenta[buses[k]] = (cuenta[buses[k]] || 0) + 1; });
    var bases = Object.keys(cuenta).sort(compararBases);
    if (b.filtroBase === undefined) b.filtroBase = baseGuardada();
    if (b.filtroBase && !cuenta[b.filtroBase]) b.filtroBase = "";
    var selBase = $("busBase");
    selBase.innerHTML = '<option value="">Todas las bases</option>' + bases.map(function (x) {
      return '<option value="' + esc(x) + '">' + esc(x) + " (" + cuenta[x] + ")</option>";
    }).join("");
    selBase.value = b.filtroBase;
    var lista = Object.keys(buses).filter(function (k) { return !b.filtroBase || buses[k] === b.filtroBase || k === interno; })
      .sort(compararInternos);
    b.listaBuses = lista;
    var selBus = $("busNumero");
    selBus.innerHTML = '<option value="">Bus…</option>' + lista.map(function (k) {
      return '<option value="' + esc(k) + '">' + esc(k) + (b.filtroBase ? "" : " · " + esc(buses[k])) + "</option>";
    }).join("");
    selBus.value = interno || "";
    var pos = lista.indexOf(interno);
    $("busAntes").disabled = !lista.length || pos === 0;
    $("busDespues").disabled = !lista.length || pos === lista.length - 1;
  }

  function irAlBus(interno) {
    var fecha = $("busFecha").value;
    if (!interno || !esFecha(fecha)) return;
    location.hash = "#/bus/" + encodeURIComponent(interno) + "/" + fecha;
  }

  // ‹ y ›: el bus anterior o el siguiente de la lista (de la base escogida).
  function moverBus(paso) {
    var lista = state.bus.listaBuses || [];
    if (!lista.length) return;
    var pos = lista.indexOf(state.bus.interno);
    var otro = lista[pos < 0 ? 0 : Math.max(0, Math.min(lista.length - 1, pos + paso))];
    if (otro && otro !== state.bus.interno) irAlBus(otro);
  }

  async function cargarBus() {
    var b = state.bus, interno = b.interno, fecha = b.fecha;
    var listo = empezarCarga("Trayendo la tarjeta del bus " + interno + "…");
    b.cargando = true;
    function de(tabla, campos) {
      return conTiempo(client.from(tabla).select(campos).eq("interno", interno).eq("dia", fecha));
    }
    try {
      var res = await Promise.all([
        conTiempo(client.from("v_tarjeta_viajes").select(CAMPOS_VIAJE).eq("interno", interno).eq("dia", fecha).order("hora_salida")),
        de("tarjeta_viajes", "clave,detalle,aperturas,bajadas,llegada_estimada,cancelado_sonar,calculado_en"),
        de("civica_lecturas", CAMPOS_REGISTRO + ",lectura"),
        de("tarjeta_pasajeros_conductor", CAMPOS_REGISTRO + ",cantidad"),
        de("tarjeta_tiquetes", CAMPOS_REGISTRO + ",cantidad"),
        de("civica_danos", "*"),
        conTiempo(client.from("tarjeta_dia_manual").select("*").eq("interno", interno).eq("dia", fecha).maybeSingle()),
        traerBases(fecha, fecha).catch(function () { return null; }),
        conTiempo(client.from("tarjeta_buses_dia").select(CAMPOS_ESTADO_BUS).eq("interno", interno).eq("dia", fecha).maybeSingle())
          .catch(function () { return { data: null }; }),
        // v8: los gestores que se subieron (solo los ven los despachadores)
        state.v8 ? conTiempo(client.from("tarjeta_gestores").select(CAMPOS_GESTOR).eq("interno", interno).eq("dia", fecha).order("leido_en"))
          .catch(function () { return { data: [] }; }) : Promise.resolve({ data: [] }),
        // v10: el personal de la empresa que se registró en este bus este día
        state.v10 ? conTiempo(client.from("v_personal_viajes").select(CAMPOS_PERSONAL).eq("interno", interno).eq("dia", fecha)
          .order("leido_en")).catch(function () { return { data: [] }; }) : Promise.resolve({ data: [] }),
        // v11.1: las novedades que reportó el conductor, cada una en su viaje
        conTiempo(client.from("conductor_novedades").select(CAMPOS_NOVEDAD).eq("interno", interno).eq("dia", fecha).order("numero"))
          .catch(function () { return { data: [] }; }),
        // el inicio de labores de los conductores (asistencias)
        traerAsistencia(fecha, false).catch(function () { return null; }),
        traerProgramacion(fecha).catch(function () { return null; }),
        traerListaPersonal().catch(function () { return null; }),
        // el alistamiento del día (sql v16)
        traerAlistamientos(fecha, false).catch(function () { return null; }),
      ]);
      if (res[0].error) throw res[0].error;
      if (b.interno !== interno || b.fecha !== fecha) return;
      b.filas = res[0].data || [];
      aprenderNombres(b.filas);
      b.recorridos = {};
      ponerBases(b.filas, res[7]);
      b.base = baseEn(res[7], interno, fecha);
      b.estadoBus = res[8] && res[8].data || null;
      b.extra = {};
      (res[1].data || []).forEach(function (x) { b.extra[x.clave] = x; });
      b.historial = { civica: res[2].data || [], pasajeros: res[3].data || [], tiquetes: res[4].data || [] };
      b.danos = res[5].data || [];
      b.diaManual = res[6].data || null;
      b.gestores = res[9] && res[9].data || [];
      b.personal = res[10] && res[10].data || [];
      b.asistencia = res[12] || null;
      b.programacion = res[13] || null;
      b.listaPersonal = res[14] || null;
      b.horas = horasDe(b.filas);
      b.novedades = res[11] && !res[11].error ? res[11].data || [] : [];
      b.alistDatos = res[15] || null;
      b.alist = alistDe(b.alistDatos, interno, (b.filas[0] && b.filas[0].placa) || (b.estadoBus && b.estadoBus.placa));
      b.alistDetalle = null;
      if (b.alist) {
        var idAlist = b.alist.id;
        traerDetalleAlist(idAlist).then(function (det) { return det; }, function () { return "error"; }).then(function (det) {
          if (b.interno !== interno || b.fecha !== fecha || !b.alist || b.alist.id !== idAlist) return;
          b.alistDetalle = det;
          if (state.vista === "bus" && b.filas) pintarBus();
        });
      }
      b.novPorClave = {};
      b.novedades.forEach(function (x) { if (x.clave_viaje) (b.novPorClave[x.clave_viaje] = b.novPorClave[x.clave_viaje] || []).push(x); });
      b.fotosPersonal = await fotosDelPersonal(b.personal.map(function (p) { return p.id_local; }))
        .catch(function () { return {}; });
      b.error = null;
      // lo manual de cada viaje (quién escribió el control): se pide con las claves ya sabidas
      var claves = b.filas.map(function (f) { return f.clave; });
      b.manualViaje = {};
      if (claves.length) {
        var man = await conTiempo(client.from("tarjeta_viajes_manual").select("*").in("clave", claves));
        (man.data || []).forEach(function (m) { b.manualViaje[m.clave] = m; });
      }
    } catch (err) {
      if (b.interno === interno && b.fecha === fecha) b.error = err;
    } finally {
      listo();
      b.cargando = false;
      if (state.vista === "bus" && b.interno === interno && b.fecha === fecha) pintarBus();
      // si mientras traía se escogió otro bus u otro día, ahora trae ese (antes se quedaba en "Trayendo…")
      if ((b.interno !== interno || b.fecha !== fecha) && b.interno && !b.filas && state.vista === "bus") cargarBus();
    }
  }

  // La cadena de un dato de un viaje: el original y sus correcciones, en orden.
  function cadenaDe(lista, clave) {
    var suyos = lista.filter(function (x) { return x.clave_viaje === clave; });
    var original = suyos.filter(function (x) { return x.corrige_a == null; })[0];
    var cadena = [];
    var actual = original;
    while (actual) {
      cadena.push(actual);
      var id = actual.id;
      actual = suyos.filter(function (x) { return x.corrige_a === id; })[0];
    }
    return cadena;
  }

  function valorDe(tipo, x) { return x[TIPOS[tipo].columna]; }

  function quienEscribio(x) {
    var partes = [];
    if (x.nombre) partes.push(capitalizar(x.nombre));
    if (x.cedula) partes.push("cédula ···" + String(x.cedula).slice(-4));
    partes.push(x.origen === "celular" ? "desde el celular" : "control");
    if (x.escrita_por_correo && x.origen !== "celular") partes.push(x.escrita_por_correo);
    return partes.join(" · ");
  }

  function pintarBus() {
    var b = state.bus;
    var cuerpo = $("busCuerpo");
    $("busTitulo").textContent = "Bus " + b.interno;
    $("busSub").textContent = fechaLarga(b.fecha);
    if (!b.filas) {
      $("busExcel").disabled = $("busImprimir").disabled = true;
      cuerpo.innerHTML = b.error ? cajaError("No se pudo traer la tarjeta: " + textoError(b.error), "recargar-bus")
        : '<p class="cargando">Trayendo la tarjeta del bus ' + esc(b.interno) + "…</p>";
      return;
    }
    if (!b.filas.length) {
      $("busExcel").disabled = $("busImprimir").disabled = true;
      cuerpo.innerHTML = avisoDelBus(b.estadoBus) + bloqueAlistamiento(b) + '<p class="vacio">El bus ' + esc(b.interno) + " no tiene viajes en la tarjeta del " +
        esc(fechaLarga(b.fecha).toLowerCase()) + "." + (b.estadoBus ? "" : " Revise el número, o puede que el programa del servidor todavía no la haya publicado.") +
        "</p>" + bloquePersonalSinViaje(b.personal || []);
      return;
    }
    $("busExcel").disabled = $("busImprimir").disabled = false;

    var r = nuevoResumen(b.interno);
    b.filas.forEach(function (f) { sumarViaje(r, f); });
    $("busSub").textContent = fechaLarga(b.fecha) + " (" + textoCorte() + ")" +
      (r.placa ? " · placa " + r.placa : "") + (b.base ? " · " + b.base : "");
    var dm = b.diaManual || {};
    var html = avisoDelBus(b.estadoBus) + '<div class="bus-cabeza">' +
      datoConductor("Conductor 1", r.conductores[0], b) +
      datoConductor("Conductor 2", r.conductores[1], b, r.conductores.length > 2 ? " y " + (r.conductores.length - 2) + " más" : "") +
      datoProgramacion(b) +
      '<div class="dato dato-ancho"><span>Rutas</span><ul>' + (r.rutas.map(function (k) {
        var f = b.filas.filter(function (x) { return x.ruta === k; })[0];
        return "<li>" + esc(k + " · " + (rutaLegible(f && f.itinerario) || "")) + "</li>";
      }).join("") || "<li>—</li>") + "</ul></div>" +
      (state.revisor
        ? '<form class="dato" data-form="dia-manual"><span>Despachadores</span><div class="dato-edit">' +
            '<input name="despachador_1" placeholder="Despachador 1" value="' + esc(dm.despachador_1 || "") + '">' +
            '<input name="despachador_2" placeholder="Despachador 2" value="' + esc(dm.despachador_2 || "") + '">' +
            '<input name="observaciones" placeholder="Observaciones del día" value="' + esc(dm.observaciones || "") + '">' +
            '<button class="btn btn-chico no-imprimir" type="submit">Guardar</button></div></form>'
        : dato("Despachadores", [dm.despachador_1, dm.despachador_2].filter(Boolean).join(" / ") || "—") +
          (dm.observaciones ? dato("Observaciones del día", dm.observaciones) : "")) +
      "</div>";
    html += '<div class="totales">' + totalesHtml(r) + "</div>";
    html += bloqueAlistamiento(b);

    html += '<div class="tabla-caja"><table class="tarjeta"><thead><tr>' +
      "<th>Viaje</th><th>Salió</th><th>Ruta</th><th>Conductor</th>" +
      '<th class="n">Sensor</th><th class="n">Conductor dice</th><th class="n">Diferencia</th><th class="n">$ Conductor</th>' +
      '<th>Cívica</th><th class="n">Tiquetes</th><th>Control</th><th class="no-imprimir"></th>' +
      "</tr></thead><tbody>";
    b.filas.forEach(function (f) {
      var abierto = !!b.abiertos[f.clave];
      html += renglonViaje(f, abierto);
      if (abierto) html += '<tr class="detalle-fila"><td colspan="12">' + detalleViaje(f) + "</td></tr>";
    });
    html += "</tbody></table></div>";
    var claves = {};
    b.filas.forEach(function (f) { claves[f.clave] = true; });
    var sueltas = (b.novedades || []).filter(function (x) { return !x.clave_viaje || !claves[x.clave_viaje]; });
    if (sueltas.length) {
      html += '<div class="registro"><div class="registro-cabeza"><b>Novedades del conductor sin viaje</b></div>' +
        '<ul class="lista-ajustes">' + sueltas.map(liNovedad).join("") + "</ul></div>";
    }
    html += bloquePersonalSinViaje((b.personal || []).filter(function (p) { return !p.clave || !claves[p.clave]; }));
    html += '<p class="pie no-imprimir">Toque un viaje para ver cada parada, quién escribió cada número y sus correcciones.' +
      (state.revisor ? "" : " Esta cuenta es de solo lectura: para corregir, hay que agregarla a tarjeta_revisores.") + "</p>";
    html += '<div class="firmas"><div>Firma del conductor</div><div>Firma de control</div></div>';
    quitarMapas();
    cuerpo.innerHTML = html;
    dibujarMapas();
  }

  // El personal que leyó el código del bus cuando no iba en un viaje (parqueado entre dos): no suma a ningún
  // viaje, pero la novedad queda en la tarjeta.
  function bloquePersonalSinViaje(lista) {
    if (!lista.length) return "";
    return '<div class="registro"><div class="registro-cabeza"><b>Personal de la empresa sin viaje</b></div>' +
      '<ul class="gestores-lista">' + lista.map(liPersonal).join("") + "</ul>" +
      '<p class="nota">Leyó el código del bus cuando el bus no iba en un viaje (más de 30 minutos antes del despacho o después ' +
      "de que llegó). Queda la novedad, pero no suma a los pasajeros de ningún viaje.</p></div>";
  }

  function liPersonal(p) {
    var foto = (state.bus.fotosPersonal || {})[p.id_local];
    return '<li class="personal-item">' + selfieDe(foto, p.nombre) + "<span><strong>" + esc(capitalizar(p.nombre)) + "</strong>" +
      (p.cargo ? " · " + esc(capitalizar(p.cargo)) : "") + " · " + hora(p.leido_en) +
      (foto && foto.lat != null ? " · " + lugarDe(foto) : "") +
      (delConductor(p) ? " " + chipOrigen(p) : "") + botonAnularPersonal(p) + "</span></li>";
  }

  // Los turnos programados del bus ese día, cada uno con su inicio de labores.
  function datoProgramacion(b) {
    var turnos = b.programacion && b.programacion.porBus[String(b.interno)] || [];
    if (!turnos.length || !b.asistencia) return "";
    var ahora = b.fecha === diaDeHoy() ? minutosDe(fmtHora.format(new Date())) : null;
    return '<div class="dato dato-ancho"><span>Programación</span><ul class="turnos">' + turnos.map(function (t) {
      var p = marcasDe(b.asistencia, t.nombre, t.bus);
      var inicio = p && p.entrada ? '<span class="inicio">Inicio ' + esc(textoMarca(p.entrada)) +
          (p.salida ? " · salida " + esc(horaMarca(p.salida)) : "") + "</span>"
        : ahora != null && ahora < minutosDe(t.entra) && minutosDe(t.entra) >= CORTE_MIN ? '<span class="inicio" data-luego>Entra a las ' + esc(t.entra) + "</span>"
        : sinInicioHtml(b, t.nombre);
      return "<li>Turno " + esc(t.turno) + " · " + esc(t.entra + "–" + t.sale) + " · " + esc(capitalizar(t.nombre)) + inicio + "</li>";
    }).join("") + "</ul></div>";
  }

  function datoConductor(titulo, conductor, b, mas) {
    return '<div class="dato"><span>' + esc(titulo) + "</span><strong>" + esc(capitalizar(conductor || "—") + (mas || "")) + "</strong>" +
      (conductor && b.asistencia ? lineaInicio(b, conductor, b.interno, true) : "") + "</div>";
  }

  function dato(titulo, valor) { return '<div class="dato"><span>' + esc(titulo) + "</span><strong>" + esc(valor) + "</strong></div>"; }

  // Arriba de la tarjeta: si el bus dejó de reportar o tuvo un aviso ese día.
  function avisoDelBus(e) {
    if (!e) return "";
    var eb = ESTADO_BUS[e.estado];
    if (!tieneAvisos(e)) {
      return e.estado === "no_contesto" && eb ? '<div class="aviso-bus" data-tono="revisa"><strong>' + esc(eb[1]) + "</strong>" +
        (e.aviso ? "<span>" + esc(e.aviso) + "</span>" : "") + "</div>" : "";
    }
    return '<div class="aviso-bus"' + (conAviso(e) ? "" : ' data-tono="revisa"') + "><strong>" +
      esc(conAviso(e) && eb ? eb[1] : "Tuvo avisos este día") + "</strong><span>" + esc(textoAvisos(e)) + "</span>" +
      (e.ultimo_gps ? '<span class="menor">Último GPS que tenía Sonar: ' + esc(momento(e.ultimo_gps)) + "</span>" : "") + "</div>";
  }

  function renglonViaje(f, abierto) {
    var llegada = f.estado_calculo === "en_curso" ? "en camino"
      : f.llego_en ? "llegó " + hora(f.llego_en) + ((state.bus.extra[f.clave] || {}).llegada_estimada ? " (calculada)" : "") : "";
    var dif = f.estado_calculo === "en_curso" || f.diferencia_con_sensor == null ? null : n(f.diferencia_con_sensor);
    var est = ESTADO_CIVICA[f.estado_civica] || ["", f.estado_civica || ""];
    return '<tr class="fila-link' + (abierto ? " viaje-abierto" : "") + '" tabindex="0" data-viaje="' + esc(f.clave) + '" aria-expanded="' + abierto + '">' +
      "<td>" + (f.sin_despacho ? '<span class="sd">SIN DESPACHO</span>' : '<span class="viaje-n">' + esc(f.viaje) + "</span>") +
        (f.salio_cancelado ? '<span class="menor">cancelado, salió igual</span>' : "") + "</td>" +
      '<td class="num"><strong>' + hora(f.hora_salida) + '</strong><span class="menor">' + esc(llegada) + "</span></td>" +
      (f.sin_despacho && f.itinerario_estimado
        ? "<td>" + esc(nombreItinerario(f.itinerario_estimado)) + '<span class="menor">como el ' + esc(f.itinerario_estimado) +
          " · lo encontró el viaje a viaje</span></td>"
        : "<td>" + esc(nombreRuta(f)) + (f.ruta ? '<span class="menor">' + esc(f.ruta) + "</span>" : "") + "</td>") +
      "<td>" + esc(capitalizar(f.conductor || "—")) + "</td>" +
      '<td class="n"><strong>' + n(f.pasajeros_sensor) + '</strong><span class="menor">subieron ' + n(f.subidas) +
        (f.estado_calculo === "en_curso" ? ", hasta ahora" : "") + "</span>" +
        (n(f.gestores) ? '<span class="menor gestor-menos">' + (n(f.gestores) === 1 ? "+1 gestor" : "+" + n(f.gestores) + " gestores") +
          " (no cuenta)</span>" : "") +
        (n(f.personal) ? '<span class="menor personal-mas">incluye ' + (n(f.personal) === 1 ? "1 del personal" : n(f.personal) + " del personal") +
          " (no se cobra)</span>" : "") + "</td>" +
      '<td class="n">' + (f.pasajeros_conductor != null ? "<strong>" + esc(f.pasajeros_conductor) + "</strong>" +
        (f.pasajeros_conductor_corregidos ? '<span class="menor">corregido</span>' : "") : chip("", "falta")) + "</td>" +
      '<td class="n">' + (dif == null ? "—" : '<span class="' + claseDif(dif) + '">' + numDif(dif) + '</span><span class="menor">' +
        pesosDif(n(f.diferencia_plata)) + "</span>") + "</td>" +
      '<td class="n">' + (f.plata_conductor != null ? pesos(n(f.plata_conductor)) : "—") +
        '<span class="menor">sensor ' + pesos(n(f.plata_sensor)) + "</span>" + repartoCelda(f) + "</td>" +
      "<td>" + (f.civica_lectura != null
        ? '<strong class="num">' + esc(f.civica_lectura) + "</strong>" + (f.civicas != null ? " · " + esc(f.civicas) + " cívicas" : "") +
          (f.lectura_corregida ? '<span class="menor">corregida</span>' : "") + '<div class="chips">' + chip(est[0], est[1]) + "</div>"
        : chip("", "falta")) + "</td>" +
      '<td class="n">' + (f.tiquetes_escaneados != null ? esc(f.tiquetes_escaneados) + (f.tiquetes_corregidos ? '<span class="menor">corregidos</span>' : "")
        : chip("", "falta")) + "</td>" +
      "<td>" + esc(f.control || "") + (f.observaciones ? '<span class="menor">' + esc(f.observaciones) + "</span>" : "") +
        (f.personal_detalle ? '<span class="menor personal-obs">Personal de la empresa: ' + esc(f.personal_detalle) + "</span>" : "") +
        novedadesDelViaje(f.clave).map(function (x) {
          return '<span class="menor nov-obs' + (x.anulado_en ? " nov-anulada" : "") + '">Novedad ' + esc(textoNovedadCorta(x)) + "</span>";
        }).join("") + "</td>" +
      '<td class="no-imprimir"><button class="btn-link" type="button" tabindex="-1">' + (abierto ? "Cerrar" : "Ver") + "</button></td>" +
      "</tr>";
  }

  // En la tarjeta del bus, debajo de "$ Conductor": tiquetes, cívica y efectivo de ese viaje (cuántos y cuánto).
  function repartoCelda(f) {
    var rp = repartoDeViaje(f);
    if (!rp) return "";
    var mal = cuentaMal(rp);
    var html = "";
    if (rp.tarifa != null && rp.tiquetes != null) {
      var linea = function (que, k, clase) {
        return '<span class="menor reparto' + (clase ? " " + clase : "") + '">' + que + " " + k + " · " + pesos(plataDe(rp, k)) + "</span>";
      };
      html += linea("tiquetes", rp.tiquetes);
      if (rp.civicas == null) {
        html += linea("cívica o efectivo", rp.sinTiquete) + '<span class="menor">' +
          (f.civica_lectura == null ? "falta la lectura de la cívica" : "falta la lectura del viaje anterior") + "</span>";
      } else {
        html += linea("cívica", rp.civicas) + linea("efectivo", rp.efectivo, "reparto-efectivo");
      }
    }
    return html + (mal ? '<div class="chips">' + chip("mal", mal) + "</div>" : "");
  }

  function detalleViaje(f) {
    var b = state.bus;
    var extra = b.extra[f.clave] || {};
    var paradas = Array.isArray(extra.detalle) ? extra.detalle : [];
    var izq = '<div><div class="bloque"><h3>Puerta por puerta</h3>';
    if (paradas.length) {
      var suben = 0, bajan = 0;
      izq += '<table><thead><tr><th>Hora</th><th class="n">Suben</th><th class="n">Bajan</th><th>Dónde</th></tr></thead><tbody>' +
        paradas.map(function (p) {
          suben += n(p.suben);
          bajan += n(p.bajan);
          var mapa = p.lat != null && p.lon != null
            ? ' <a class="no-imprimir" href="https://www.google.com/maps?q=' + encodeURIComponent(p.lat + "," + p.lon) + '" target="_blank" rel="noopener">mapa</a>' : "";
          return '<tr><td class="num">' + hora(p.hora) + '</td><td class="n">' + (n(p.suben) || "") + '</td><td class="n">' + (n(p.bajan) || "") + "</td>" +
            "<td>" + esc(p.donde || "") + mapa + (p.tapado ? " " + chip("revisa", "bloqueo") : "") + "</td></tr>";
        }).join("") +
        '</tbody><tfoot><tr><td>Total</td><td class="n">' + suben + '</td><td class="n">' + bajan + "</td><td></td></tr></tfoot></table>" +
        '<p class="nota">' + (extra.aperturas ? "La puerta se abrió " + extra.aperturas + " veces (también las que no movieron a nadie). " : "") +
        (n(f.recortados) ? n(f.recortados) + " subidas pasaron del tope de 19. " : "") +
        (paradas.some(function (p) { return p.tapado; }) ? "Con bloqueo, el conteo puede llegar tarde, en la parada siguiente." : "") + "</p>";
    } else {
      izq += '<p class="nota">Este viaje se publicó sin el detalle de cada parada. Aparece cuando el programa del servidor lo vuelva a publicar con la versión nueva.</p>';
    }
    izq += "</div>";

    // Control y observaciones del viaje
    var m = (b.manualViaje || {})[f.clave] || {};
    izq += '<div class="bloque"><h3>Control y observaciones</h3>';
    if (state.revisor) {
      izq += '<form class="form-linea" data-form="viaje-manual" data-clave="' + esc(f.clave) + '">' +
        '<label class="campo"><span>Control</span><input name="control" value="' + esc(m.control || "") + '" maxlength="40"></label>' +
        '<label class="campo"><span>Observaciones</span><input name="observaciones" value="' + esc(m.observaciones || "") + '" maxlength="300"></label>' +
        '<button class="btn" type="submit">Guardar</button></form>';
    } else {
      izq += '<p class="nota">' + esc([m.control, m.observaciones].filter(Boolean).join(" · ") || "Nada escrito.") + "</p>";
    }
    if (m.editado_por_correo) izq += '<p class="nota">Lo escribió ' + esc(m.editado_por_correo) + " el " + esc(momento(m.editado_en)) + ".</p>";
    izq += "</div></div>";

    // Lo que escribió el conductor y las correcciones
    var der = "<div><h3>Lo que escribieron</h3>";
    ["civica", "pasajeros", "tiquetes"].forEach(function (tipo) {
      var cadena = b.historial ? cadenaDe(b.historial[tipo], f.clave) : [];
      der += '<div class="registro"><div class="registro-cabeza"><b>' + esc(TIPOS[tipo].nombre) + "</b>" +
        (state.revisor ? '<button class="btn btn-chico" type="button" data-corregir="' + tipo + '" data-clave="' + esc(f.clave) + '">' +
          (cadena.length ? "Corregir" : "Escribir") + "</button>" : "") + "</div>";
      if (!cadena.length) {
        der += '<p class="nota">' + (tipo === "tiquetes" && f.tiquetes_escaneados != null
          ? "La tarjeta tiene " + esc(f.tiquetes_escaneados) + " (los puso un despachador en lo manual)."
          : "No lo ha escrito.") + "</p>";
      } else {
        der += '<ol class="cadena">' + cadena.map(function (x, i) {
          return '<li class="' + (i === cadena.length - 1 ? "vigente" : "") + '">' + (i ? "→ " : "") +
            "<strong>" + esc(valorDe(tipo, x)) + "</strong> · " + esc(quienEscribio(x)) + " · " + esc(momento(x.escrita_en)) +
            (x.motivo ? '<span class="motivo">“' + esc(x.motivo) + "”</span>" : "") + "</li>";
        }).join("") + "</ol>";
      }
      der += "</div>";
    });

    // v11.1: las novedades que reportó el conductor en este viaje (con su video y anular)
    var novs = novedadesDelViaje(f.clave);
    if (novs.length) {
      der += '<div class="registro"><div class="registro-cabeza"><b>Novedades del conductor</b></div><ul class="lista-ajustes">' +
        novs.map(liNovedad).join("") + "</ul></div>";
    }

    // v10: el personal de la empresa que se registró en este viaje (suma en pasajeros, no se cobra)
    var delPersonal = (b.personal || []).filter(function (p) { return p.clave === f.clave; });
    if (delPersonal.length) {
      der += '<div class="registro"><div class="registro-cabeza"><b>Personal de la empresa</b></div><ul class="gestores-lista">' +
        delPersonal.map(liPersonal).join("") + "</ul>" +
        '<p class="nota">Leyó el código del bus en el celular del conductor' + (state.v17 ? ", o el conductor lo registró con una foto (si no tenía internet)" : "") +
        ". Va en los pasajeros del viaje, pero su pasaje no se cobra.</p></div>";
    }

    // Gestores que se subieron en este viaje (v8): el sensor los contó; la tarjeta resta los que cuadran
    var suyos = (b.gestores || []).filter(function (g) { return g.clave_viaje === f.clave; });
    if (suyos.length) {
      der += '<div class="registro"><div class="registro-cabeza"><b>Gestores que subieron</b></div><ul class="gestores-lista">' +
        suyos.map(function (g) {
          return "<li>" + resultadoGestor(g) + " <strong>" + esc(capitalizar(g.nombre || "Cédula ···" + String(g.dni || "").slice(-4))) +
            "</strong> · " + hora(g.leido_en) + (g.donde ? " · " + esc(g.donde) : "") +
            (g.motivo ? '<span class="menor">' + esc(g.motivo) + "</span>" : "") + "</li>";
        }).join("") + "</ul>" +
        '<p class="nota">El conductor leyó el código del gestor; los que se restaron no cuentan en los pasajeros del viaje.</p></div>';
    }

    // Daños del validador reportados en este viaje
    b.danos.filter(function (d) { return d.clave_viaje === f.clave; }).forEach(function (d) {
      der += '<div class="dano" data-estado="' + esc(d.estado) + '"><div class="registro-cabeza"><b>Daño del validador</b>' +
        chip(d.estado === "aprobado" ? "ok" : d.estado === "rechazado" ? "mal" : "revisa",
          d.estado === "aprobado" ? "Aprobado" : d.estado === "rechazado" ? "Rechazado" : "Por revisar") + "</div>" +
        "<p>" + (d.lectura_final_viejo != null ? "El viejo quedó en <strong>" + esc(d.lectura_final_viejo) + "</strong> · " : "") +
          "el nuevo arrancó en <strong>" + esc(d.lectura_inicial_nuevo) + "</strong></p>" +
        "<p>" + esc(d.descripcion) + "</p>" +
        '<p class="nota">Lo reportó ' + esc(capitalizar(d.nombre || d.reportado_por_correo || "")) + " · " + esc(momento(d.reportado_en)) +
          (d.revisado_en ? " · revisado por " + esc(d.revisado_por_correo) + " · " + esc(momento(d.revisado_en)) : "") +
          (d.nota_revision ? " · “" + esc(d.nota_revision) + "”" : "") + "</p>" +
        '<div class="acciones no-imprimir"><button class="btn btn-chico" type="button" data-foto="' + esc(d.foto) + '">Ver la foto</button>' +
        (state.revisor && d.estado === "reportado"
          ? '<button class="btn btn-chico btn-primario" type="button" data-dano-aprobar="' + d.id + '">Aprobar</button>' +
            '<button class="btn btn-chico" type="button" data-dano-rechazar="' + d.id + '">Rechazar</button>' : "") +
        "</div></div>";
    });
    der += "</div>";
    return '<div class="detalle">' + bloqueRecorrido(f) + izq + der + "</div>";
  }

  // ---------------------------------------------------------------- el mapa del recorrido
  // El recorrido GPS lo publica el programa de la oficina en tarjeta_recorridos (sql v7) cuando el viaje
  // llega, en "polilínea codificada". Encima van las paradas donde se abrió la puerta (tarjeta_viajes.detalle).
  // Leaflet se carga solo al abrir el primer viaje, para que la página arranque liviana.
  var LEAFLET = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/";
  var cargaLeaflet = null;
  var mapas = [];

  function cargarLeaflet() {
    if (window.L) return Promise.resolve(window.L);
    if (!cargaLeaflet) {
      cargaLeaflet = new Promise(function (si, no) {
        var css = document.createElement("link");
        css.rel = "stylesheet";
        css.href = LEAFLET + "leaflet.css";
        document.head.appendChild(css);
        var js = document.createElement("script");
        js.src = LEAFLET + "leaflet.js";
        js.onload = function () { si(window.L); };
        js.onerror = function () { cargaLeaflet = null; no(new Error("No cargó el mapa")); };
        document.head.appendChild(js);
      });
    }
    return cargaLeaflet;
  }

  // "polilínea codificada" (el formato de Google, 5 decimales) -> [[lat, lon], ...]
  function leerPolilinea(texto) {
    var puntos = [], i = 0, lat = 0, lon = 0;
    while (i < texto.length) {
      var v = [0, 0];
      for (var k = 0; k < 2; k++) {
        var b, valor = 0, corrida = 0;
        do {
          b = texto.charCodeAt(i++) - 63;
          valor |= (b & 0x1f) << corrida;
          corrida += 5;
        } while (b >= 0x20);
        v[k] = valor & 1 ? ~(valor >> 1) : valor >> 1;
      }
      lat += v[0];
      lon += v[1];
      puntos.push([lat / 1e5, lon / 1e5]);
    }
    return puntos;
  }

  function bloqueRecorrido(f) {
    var titulo, explica;
    if (f.sin_despacho) {
      titulo = f.itinerario_estimado
        ? "Sin despacho · como el " + f.itinerario_estimado + " · " + nombreItinerario(f.itinerario_estimado)
        : "Sin despacho · itinerario sin identificar";
      explica = "No tiene despacho en Sonar: lo encontró el viaje a viaje porque se subieron " + n(f.subidas) + " personas" +
        (f.punto_salida ? " en " + f.punto_salida : "") + (f.punto_llegada ? " y se bajaron en " + f.punto_llegada : "") +
        (f.itinerario_estimado ? ". El itinerario es el que va de ahí a allá; Sonar no lo dice." : ".");
    } else {
      titulo = f.ruta ? "Itinerario " + f.ruta + " · " + (rutaLegible(f.itinerario) || nombreItinerario(f.ruta)) : "Sin itinerario en Sonar";
      explica = "El itinerario es el del despacho en Sonar" +
        (f.punto_salida || f.punto_llegada ? "; la gente se subió" + (f.punto_salida ? " en " + f.punto_salida : " fuera de los puntos") +
          " y se bajó" + (f.punto_llegada ? " en " + f.punto_llegada : " fuera de los puntos") : "") + ".";
    }
    return '<div class="recorrido no-imprimir"><div class="recorrido-cabeza"><h3>' + esc(titulo) + "</h3>" +
      '<span class="leyenda"><i style="background:' + (f.sin_despacho ? "#c2410c" : "#0b6b3a") + '"></i>recorrido' +
      '<i class="punto" style="background:#16a34a"></i>suben<i class="punto" style="background:#d97706"></i>solo bajan' +
      ((state.bus.gestores || []).some(function (g) { return g.clave_viaje === f.clave; })
        ? '<i class="punto" style="background:' + COLOR_GESTOR + '"></i>gestor' : "") + "</span></div>" +
      '<p class="nota">' + esc(explica) + "</p>" +
      '<div class="mapa" data-mapa="' + esc(f.clave) + '"></div><p class="nota mapa-nota"></p></div>';
  }

  function quitarMapas() {
    mapas.forEach(function (m) { try { m.remove(); } catch (_) {} });
    mapas = [];
  }

  async function recorridoDe(clave) {
    var b = state.bus;
    b.recorridos = b.recorridos || {};
    if (!(clave in b.recorridos)) {
      try {
        var r = await conTiempo(client.from("tarjeta_recorridos").select("recorrido,puntos").eq("clave", clave).maybeSingle(), 15000);
        b.recorridos[clave] = r.error ? null : r.data || null;
      } catch (_) {
        b.recorridos[clave] = null;
      }
    }
    return b.recorridos[clave];
  }

  async function dibujarMapas() {
    var cajas = Array.prototype.slice.call(document.querySelectorAll("[data-mapa]"));
    if (!cajas.length) return;
    var L;
    try {
      L = await cargarLeaflet();
    } catch (_) {
      cajas.forEach(function (c) { c.hidden = true; c.nextSibling.textContent = "No cargó el mapa. Revise el internet y vuelva a abrir el viaje."; });
      return;
    }
    cajas.forEach(function (caja) { dibujarMapa(L, caja); });
  }

  async function dibujarMapa(L, caja) {
    var b = state.bus, clave = caja.getAttribute("data-mapa");
    var f = (b.filas || []).filter(function (x) { return x.clave === clave; })[0];
    if (!f) return;
    var rec = await recorridoDe(clave);
    if (!caja.isConnected) return;               // se cerró o se volvió a pintar mientras tanto
    var nota = caja.nextSibling;
    var paradas = ((b.extra[clave] || {}).detalle || []).filter(function (p) { return p.lat != null && p.lon != null; });
    var linea = rec && rec.recorrido ? leerPolilinea(rec.recorrido) : [];
    if (!linea.length && !paradas.length) {
      caja.hidden = true;
      nota.textContent = "Este viaje no tiene puntos para el mapa.";
      return;
    }
    var mapa = L.map(caja, { scrollWheelZoom: false });
    mapas.push(mapa);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(mapa);
    var limites = [];
    if (linea.length) {
      L.polyline(linea, { color: f.sin_despacho ? "#c2410c" : "#0b6b3a", weight: 4, opacity: 0.85 }).addTo(mapa);
      limites = limites.concat(linea);
    }
    paradas.forEach(function (p) {
      var suben = n(p.suben), bajan = n(p.bajan);
      L.circleMarker([p.lat, p.lon], {
        radius: 4 + Math.min(8, Math.sqrt(suben + bajan) * 1.6), color: "#fff", weight: 1.5,
        fillColor: suben ? "#16a34a" : "#d97706", fillOpacity: 0.9,
      }).bindTooltip(hora(p.hora) + (suben ? " · suben " + suben : "") + (bajan ? " · bajan " + bajan : "") +
        (p.donde ? " · " + p.donde : "") + (p.tapado ? " · bloqueo" : "")).addTo(mapa);
      limites.push([p.lat, p.lon]);
    });
    // Donde el conductor leyó el código de un gestor
    (b.gestores || []).filter(function (g) { return g.clave_viaje === clave && g.lat != null && g.lon != null; }).forEach(function (g) {
      L.circleMarker([g.lat, g.lon], { radius: 8, color: "#fff", weight: 2, fillColor: COLOR_GESTOR, fillOpacity: 0.95 })
        .bindTooltip("Gestor " + capitalizar(g.nombre || "") + " · " + hora(g.leido_en) + " · " +
          (g.resta ? "se restó" : "no se restó")).addTo(mapa);
      limites.push([g.lat, g.lon]);
    });
    if (linea.length) {
      etiqueta(L, mapa, linea[0], "Salió " + hora(f.hora_salida));
      etiqueta(L, mapa, linea[linea.length - 1], f.llego_en ? "Llegó " + hora(f.llego_en) : "Último punto");
    }
    mapa.fitBounds(limites, { padding: [28, 28], maxZoom: 15 });
    nota.textContent = linea.length
      ? "Recorrido GPS de Sonar, desde el despacho hasta la llegada. Toque un punto para ver la hora y cuántos subieron o bajaron."
      : f.estado_calculo === "en_curso"
        ? "El recorrido GPS sale cuando el viaje llegue. Por ahora, solo las paradas donde se abrió la puerta."
        : "Todavía no está el recorrido GPS de este viaje (lo publica el programa de la oficina). Por ahora, solo las paradas donde se abrió la puerta.";
  }

  function etiqueta(L, mapa, punto, texto) {
    L.circleMarker(punto, { radius: 6, color: "#111", weight: 2, fillColor: "#fff", fillOpacity: 1 })
      .bindTooltip(texto, { permanent: true, direction: "top", offset: [0, -6], className: "mapa-etiqueta" }).addTo(mapa);
  }

  // ---------------------------------------------------------------- corregir lo del conductor
  function abrirCorregir(tipo, clave) {
    var b = state.bus;
    var f = b.filas.filter(function (x) { return x.clave === clave; })[0];
    if (!f) return;
    var t = TIPOS[tipo];
    var cadena = cadenaDe(b.historial[tipo], clave);
    var vigente = cadena[cadena.length - 1];
    var viaje = f.sin_despacho ? "el viaje sin despacho de las " + hora(f.hora_salida) : "el viaje " + f.viaje + " (" + hora(f.hora_salida) + ")";
    abrirHoja((vigente ? "Corregir " : "Escribir ") + t.que,
      '<p class="nota">Bus ' + esc(b.interno) + " · " + esc(viaje) + ". Nada se borra: queda lo de antes, quién corrigió, cuándo y por qué.</p>" +
      (vigente ? '<div class="valor-actual">Dice <strong>' + esc(valorDe(tipo, vigente)) + "</strong> · " + esc(quienEscribio(vigente)) + "</div>" : "") +
      '<form id="formCorregir" novalidate>' +
        '<label class="campo"><span>' + esc(t.etiqueta) + (vigente ? " correcto" : "") + "</span>" +
          '<input id="corrValor" inputmode="numeric" autocomplete="off" maxlength="' + t.largo + '"></label>' +
        '<div id="corrCuenta" class="cuenta-vivo" aria-live="polite"></div>' +
        '<label class="campo" style="margin-top:10px"><span>¿Por qué? (obligatorio)</span>' +
          '<textarea id="corrMotivo" maxlength="300" placeholder="Ej.: en la foto del validador se lee 2090"></textarea></label>' +
        '<p id="corrError" class="error" hidden style="margin-top:10px"></p>' +
        '<div class="acciones"><button class="btn btn-primario" type="submit" id="corrGuardar">Guardar</button>' +
        '<button class="btn" type="button" data-cerrar-hoja>Cancelar</button></div>' +
      "</form>",
      function (caja) {
        caja.querySelector("#corrValor").addEventListener("input", function (ev) {
          ev.target.value = ev.target.value.replace(/\D/g, "");
          pintarCuentaCorreccion(tipo, f);
        });
        caja.querySelector("#formCorregir").addEventListener("submit", function (ev) {
          ev.preventDefault();
          guardarCorreccion(tipo, f, vigente);
        });
      });
  }

  // La cuenta del viaje con el número que va escribiendo, como en Mi tarjeta del portal. Pasajeros y tiquetes:
  // más de 19, o más tiquetes y cívicas que pasajeros, no deja guardar. La cívica cambia las cívicas de este
  // viaje (su lectura - la del anterior) y las del siguiente (la suya - esta): se dice cómo quedan, y si no
  // cuadran solo avisa (el número del validador es el real).
  function cuentaCorreccion(tipo, f, texto) {
    var valor = texto === "" || texto == null ? null : Number(texto);
    var lineas = [], avisos = [], mal = "";
    if (valor == null) return { lineas: lineas, avisos: avisos, mal: mal };
    if (tipo === "pasajeros" || tipo === "tiquetes") {
      var pas = tipo === "pasajeros" ? valor : f.pasajeros_conductor;
      var tiq = tipo === "tiquetes" ? valor : f.tiquetes_escaneados;
      if (valor > CUPO) {
        mal = "Máximo " + CUPO + " " + (tipo === "pasajeros" ? "pasajeros" : "tiquetes") + ": es el cupo del bus.";
      } else if (pas != null) {
        var r = repartir(pas, f.personal, tiq, civicasDe(f), f.tarifa);
        if (r.sobran) mal = "No cuadra: " + textoSobran(r) + ". Revise los números (o corrija primero la cívica).";
        else lineas.push(textoCuenta(r));
      }
      return { lineas: lineas, avisos: avisos, mal: mal };
    }
    // la cívica: los viajes vecinos del bus, por hora de salida
    var orden = state.bus.filas.slice().sort(function (a, b) { return String(a.hora_salida).localeCompare(String(b.hora_salida)); });
    var k = orden.indexOf(f);
    var sig = orden[k + 1], ant = orden[k - 1];
    var cuenta = function (x, civ, quien) {
      if (x.pasajeros_conductor == null) return;
      var r = repartir(x.pasajeros_conductor, x.personal, x.tiquetes_escaneados, civ, x.tarifa);
      var dice = quien + " tuvo " + enCivicas(civ);
      if (r.sobran) avisos.push(dice + " y no cuadra: " + textoSobran(r) + ".");
      else lineas.push(dice + ": " + textoCuenta(r));
    };
    // el primer viaje del día: la lectura anterior es la del último despacho del bus (lectura_anterior de la vista)
    var lecAnt = ant ? ant.civica_lectura : f.lectura_anterior;
    if (lecAnt != null && valor >= n(lecAnt)) cuenta(f, valor - n(lecAnt), "Este viaje");
    if (sig && sig.civica_lectura != null && n(sig.civica_lectura) >= valor) {
      cuenta(sig, n(sig.civica_lectura) - valor, sig.sin_despacho ? "El viaje siguiente (sin despacho)" : "El viaje siguiente (" + sig.viaje + ")");
    }
    return { lineas: lineas, avisos: avisos, mal: mal };
  }

  function pintarCuentaCorreccion(tipo, f) {
    var caja = $("corrCuenta");
    if (!caja) return;
    var c = cuentaCorreccion(tipo, f, $("corrValor").value.trim());
    caja.innerHTML = (c.mal ? '<p class="cuenta-mal">' + esc(c.mal) + "</p>" : "") +
      c.lineas.map(function (l) { return '<p class="cuenta-linea">' + esc(l) + "</p>"; }).join("") +
      c.avisos.map(function (l) { return '<p class="cuenta-aviso">' + esc(l) + "</p>"; }).join("");
    $("corrGuardar").disabled = !!c.mal;
  }

  async function guardarCorreccion(tipo, f, vigente) {
    var t = TIPOS[tipo];
    var valor = $("corrValor").value.trim();
    var motivo = $("corrMotivo").value.trim();
    var error = $("corrError");
    var falla = !valor ? "Escriba el número." : cuentaCorreccion(tipo, f, valor).mal || (!motivo ? "Escriba por qué." :
      vigente && Number(valor) === Number(valorDe(tipo, vigente)) ? "Es el mismo número que ya tiene." : "");
    if (falla) {
      error.textContent = falla;
      error.hidden = false;
      return;
    }
    var fila = { clave_viaje: f.clave, dia: f.dia, interno: f.interno, corrige_a: vigente ? vigente.id : null, motivo: motivo, origen: "programa_central" };
    fila[t.columna] = Number(valor);
    $("corrGuardar").disabled = true;
    try {
      var res = await conTiempo(client.from(t.tabla).insert(fila));
      if (res.error) throw res.error;
      cerrarHoja();
      aviso("Guardado: " + t.que + " del bus " + f.interno + " ahora dice " + valor + ".");
      refrescarTrasEscribir();
    } catch (err) {
      error.textContent = textoError(err);
      error.hidden = false;
      $("corrGuardar").disabled = false;
      if (err && err.code === "23505") refrescarTrasEscribir();
    }
  }

  // Después de escribir: la tarjeta del bus se vuelve a traer, y el día también cuando se abra.
  function refrescarTrasEscribir() {
    if (state.dia.fecha === state.bus.fecha) state.dia.filas = null;
    cargarBus();
  }

  // ---------------------------------------------------------------- control, observaciones, despachadores
  async function guardarManualViaje(form) {
    var clave = form.getAttribute("data-clave");
    var boton = form.querySelector("button");
    boton.disabled = true;
    try {
      var res = await conTiempo(client.from("tarjeta_viajes_manual").upsert({
        clave: clave,
        control: form.control.value.trim() || null,
        observaciones: form.observaciones.value.trim() || null,
      }, { onConflict: "clave" }));
      if (res.error) throw res.error;
      aviso("Guardado el control del viaje.");
      refrescarTrasEscribir();
    } catch (err) {
      aviso("No se pudo guardar: " + textoError(err), "mal");
      boton.disabled = false;
    }
  }

  async function guardarManualDia(form) {
    var b = state.bus;
    var boton = form.querySelector("button");
    boton.disabled = true;
    try {
      var res = await conTiempo(client.from("tarjeta_dia_manual").upsert({
        dia: b.fecha, interno: b.interno,
        despachador_1: form.despachador_1.value.trim() || null,
        despachador_2: form.despachador_2.value.trim() || null,
        observaciones: form.observaciones.value.trim() || null,
      }, { onConflict: "dia,interno" }));
      if (res.error) throw res.error;
      aviso("Guardados los despachadores del bus " + b.interno + ".");
      refrescarTrasEscribir();
    } catch (err) {
      aviso("No se pudo guardar: " + textoError(err), "mal");
      boton.disabled = false;
    }
  }

  // ---------------------------------------------------------------- daños del validador
  async function verFoto(ruta) {
    abrirHoja("Foto del validador", '<p class="cargando">Trayendo la foto…</p>');
    try {
      var res = await conTiempo(client.storage.from("civica-evidencias").createSignedUrl(ruta, 600));
      if (res.error) throw res.error;
      $("hojaCuerpo").innerHTML = '<img src="' + esc(res.data.signedUrl) + '" alt="Foto del validador">' +
        '<p class="nota">' + esc(ruta) + '</p><a class="btn" href="' + esc(res.data.signedUrl) + '" target="_blank" rel="noopener">Abrir en grande</a>';
    } catch (err) {
      $("hojaCuerpo").innerHTML = '<p class="caja-error">No se pudo traer la foto: ' + esc(textoError(err)) + "</p>";
    }
  }

  function abrirRevisarDano(id, aprobar) {
    var d = state.bus.danos.filter(function (x) { return String(x.id) === String(id); })[0];
    if (!d) return;
    abrirHoja(aprobar ? "Aprobar el daño del validador" : "Rechazar el daño del validador",
      '<p class="nota">' + (aprobar
        ? "Al aprobarlo, las cívicas de ese viaje se cuentan con los números del reporte (lo que marcó el viejo y con cuál arrancó el nuevo)."
        : "Al rechazarlo, las cívicas se cuentan como si no hubiera pasado nada.") + " Se revisa una sola vez.</p>" +
      '<form id="formDano" novalidate><label class="campo"><span>Nota' + (aprobar ? " (si quiere)" : " (obligatoria: por qué se rechaza)") + "</span>" +
        '<textarea id="danoNota" maxlength="300"></textarea></label>' +
        '<p id="danoError" class="error" hidden style="margin-top:10px"></p>' +
        '<div class="acciones"><button class="btn ' + (aprobar ? "btn-primario" : "btn-peligro") + '" type="submit" id="danoGuardar">' +
          (aprobar ? "Aprobar" : "Rechazar") + '</button><button class="btn" type="button" data-cerrar-hoja>Cancelar</button></div></form>',
      function (caja) {
        caja.querySelector("#formDano").addEventListener("submit", async function (ev) {
          ev.preventDefault();
          var nota = $("danoNota").value.trim();
          if (!aprobar && !nota) {
            $("danoError").textContent = "Escriba por qué se rechaza.";
            $("danoError").hidden = false;
            return;
          }
          $("danoGuardar").disabled = true;
          try {
            var res = await conTiempo(client.from("civica_danos").update({ estado: aprobar ? "aprobado" : "rechazado", nota_revision: nota || null })
              .eq("id", d.id).select("id"));
            if (res.error) throw res.error;
            if (!res.data || !res.data.length) throw { code: "42501" };
            cerrarHoja();
            aviso(aprobar ? "Daño aprobado." : "Daño rechazado.");
            refrescarTrasEscribir();
          } catch (err) {
            $("danoError").textContent = textoError(err);
            $("danoError").hidden = false;
            $("danoGuardar").disabled = false;
          }
        });
      });
  }

  // ================================================================ gestores (sql v8, ya no se usa)
  // Lo de la v8 (el gestor mostraba un código con la huella y el conductor lo leía) quedó sin uso desde el
  // 16-oct: si algún día hubiera algo en tarjeta_gestores, la tarjeta del bus lo sigue mostrando.
  var CAMPOS_GESTOR = "id_local,dia,interno,clave_viaje,dni,nombre,marcado_en,leido_en,lat,lon,donde,valido,resta,motivo";
  var COLOR_GESTOR = "#7c3aed";

  function resultadoGestor(g) {
    if (g.resta) return chip("ok", "Se restó");
    if (g.motivo && /^Sospechoso/.test(g.motivo)) return chip("mal", "Sospechoso");
    return chip("revisa", "No se restó");
  }

  // ================================================================ personal de la empresa (sql v10)
  // Al subir, el conductor muestra en su celular el código del bus y la persona (gestora, auxiliar,
  // mecánico...) lo lee con la app del personal y se toma una selfie. Supabase pega cada registro al
  // viaje de ese bus: suma en los pasajeros, su pasaje no se cobra y quién fue va en las observaciones.
  // Quién, bus, viaje y hora los ve cualquiera con sesión (v_personal_viajes); la selfie, la cédula y el
  // lugar, solo los despachadores (personal_subidas). La pestaña conserva el enlace #/gestores.
  var CAMPOS_PERSONAL = "id_local,dia,interno,viaje,clave,despacho_en,nombre,cargo,leido_en,recibido_en";
  var CAMPOS_PERSONAL_HOJA = "id_local,dni,dni_conductor,selfie,lat,lon,precision_m,dispositivo";

  // v17 (22-oct-2026): si la persona no tiene internet, el CONDUCTOR la registra desde su portal (leyendo el código
  // de la app de ella, o escribiendo la cédula) y le toma una foto. Cuenta igual (suma, no se cobra), pero aquí sale
  // "Lo registró el conductor" con esa foto, y un despachador lo puede anular: deja de contar en la tarjeta y la
  // movilidad (personal_anular_subida). Lo anulado ya no sale en v_personal_viajes; los despachadores lo ven aparte.
  function delConductor(p) { return !!p && /^conductor_/.test(p.origen || ""); }

  function chipOrigen(p) {
    return chip("revisa", "Lo registró el conductor") +
      '<span class="menor">' + (p.origen === "conductor_qr" ? "leyó el código de la app de la persona" : "escribió la cédula a mano") + "</span>";
  }

  function botonAnularPersonal(p) {
    return state.revisor && state.v17
      ? ' <button class="btn btn-chico" type="button" data-per-anular="' + esc(p.id_local) + '">Anular</button>' : "";
  }

  function registroPersonalDe(id) {
    var todos = (state.ges.registros || []).concat(state.bus.personal || []);
    for (var i = 0; i < todos.length; i++) if (todos[i].id_local === id) return todos[i];
    return null;
  }

  function abrirAnularPersonal(id) {
    var p = registroPersonalDe(id);
    if (!p) return;
    abrirHoja("Anular el registro del personal",
      "<p><strong>" + esc(capitalizar(p.nombre || "Sin nombre")) + "</strong>" + (p.cargo ? " · " + esc(capitalizar(p.cargo)) : "") +
        " en el " + esc(p.interno) + " · " + esc(momento(p.leido_en)) + "</p>" +
      (delConductor(p) ? '<p class="nota">Lo registró el conductor (' + (p.origen === "conductor_qr" ? "con el código de la app de la persona" : "escribió la cédula") +
        "). Mire la foto antes de anular.</p>" : "") +
      '<p class="nota">No se borra: queda anulado, con quién, cuándo y por qué. Deja de contar como personal de la empresa en la tarjeta y la ' +
        "movilidad del " + esc(p.interno) + " (ese pasajero vuelve a cobrarse).</p>" +
      '<form id="formAnularPersonal" novalidate><label class="campo"><span>Por qué</span><textarea id="anularPerMotivo" maxlength="300"></textarea></label>' +
      '<p id="anularPerError" class="error" hidden></p>' +
      '<div class="acciones"><button class="btn btn-peligro" type="submit" id="anularPerGuardar">Anular</button>' +
      '<button class="btn" type="button" data-cerrar-hoja>Cancelar</button></div></form>',
      function (caja) {
        caja.querySelector("#formAnularPersonal").addEventListener("submit", async function (ev) {
          ev.preventDefault();
          var motivo = $("anularPerMotivo").value.trim();
          if (motivo.length < 3) {
            $("anularPerError").textContent = "Escriba por qué.";
            $("anularPerError").hidden = false;
            return;
          }
          $("anularPerGuardar").disabled = true;
          try {
            var res = await conTiempo(client.rpc("personal_anular_subida", { p_id_local: p.id_local, p_motivo: motivo }));
            if (res.error) throw res.error;
            cerrarHoja();
            aviso("Registro de " + capitalizar(p.nombre || "la persona") + " anulado.");
            state.mov.filas = null;              // la movilidad se vuelve a traer al abrirla
            if (state.vista === "bus") cargarBus(); else cargarGestores();
          } catch (err) {
            $("anularPerError").textContent = textoError(err);
            $("anularPerError").hidden = false;
            $("anularPerGuardar").disabled = false;
          }
        });
      });
  }

  // Lo anulado de un día (solo los despachadores: sale de la hoja personal_subidas).
  async function anuladosDelPersonal(fecha) {
    if (!state.revisor || !state.v17) return [];
    var corte = horaCorte();
    var res = await conTiempo(client.from("personal_subidas")
      .select("id_local,nombre,cargo,interno,leido_en,origen,anulada_en,anulada_por,anulada_motivo")
      .not("anulada_en", "is", null)
      .gte("leido_en", fecha + "T" + corte + ":00-05:00").lt("leido_en", sumarDias(fecha, 1) + "T" + corte + ":00-05:00")
      .order("leido_en"));
    if (res.error) throw res.error;
    return res.data || [];
  }

  // La selfie y el lugar de unos registros (solo los despachadores; a los demás no les llega nada).
  async function fotosDelPersonal(ids) {
    var fotos = {};
    if (!state.revisor || !ids.length) return fotos;
    for (var i = 0; i < ids.length; i += 100) {
      var res = await conTiempo(client.from("personal_subidas").select(CAMPOS_PERSONAL_HOJA).in("id_local", ids.slice(i, i + 100)));
      if (res.error) throw res.error;
      (res.data || []).forEach(function (x) { fotos[x.id_local] = x; });
    }
    return fotos;
  }

  function selfieDe(foto, nombre) {
    return foto && /^data:image\//.test(foto.selfie || "")
      ? '<img class="selfie selfie-personal" src="' + esc(foto.selfie) + '" alt="Selfie de ' + esc(capitalizar(nombre)) +
        '" title="Ver la foto" data-selfie="' + esc(foto.id_local) + '">'
      : "";
  }

  function lugarDe(foto) {
    if (!foto || foto.lat == null || foto.lon == null) return "—";
    return '<a href="https://www.google.com/maps?q=' + Number(foto.lat).toFixed(6) + "," + Number(foto.lon).toFixed(6) +
      '" target="_blank" rel="noopener">Ver en el mapa</a>' +
      (foto.precision_m ? '<span class="menor">± ' + Math.round(foto.precision_m) + " m</span>" : "");
  }

  function verSelfie(id) {
    var foto = (state.ges.fotos || {})[id] || (state.bus.fotosPersonal || {})[id];
    if (!foto) return;
    var porConductor = delConductor(foto);
    abrirHoja(porConductor ? "Foto que tomó el conductor" : "Selfie al registrarse", '<img class="selfie-foto" src="' + esc(foto.selfie) + '" alt="Foto">' +
      '<p class="nota">Cédula ' + esc(foto.dni) + (foto.dni_conductor
        ? (porConductor ? " · la registró el conductor de cédula " : " · el código lo mostró el conductor de cédula ") + esc(foto.dni_conductor)
        : "") +
      (porConductor ? (foto.origen === "conductor_qr" ? " (leyó el código de la app de la persona)" : " (escribió la cédula a mano)") : "") +
      "</p>");
  }

  function abrirGestores(fecha) {
    var g = state.ges;
    var cambio = g.fecha !== fecha;
    g.fecha = fecha;
    $("gesFecha").value = fecha;
    actualizarPestanas();
    if (cambio || !g.registros) {
      g.registros = null;
      g.error = null;
      pintarGestores();
      cargarGestores();
    } else {
      pintarGestores();
    }
  }

  async function cargarGestores() {
    var g = state.ges, fecha = g.fecha;
    if (!state.v10) { pintarGestores(); return; }
    var listo = empezarCarga("Trayendo el personal de la empresa…");
    g.cargando = true;
    try {
      var res = await conTiempo(client.from("v_personal_viajes").select(CAMPOS_PERSONAL).eq("dia", fecha).order("leido_en"));
      if (res.error) throw res.error;
      var fotos = await fotosDelPersonal((res.data || []).map(function (x) { return x.id_local; }))
        .catch(function () { return {}; });
      var anulados = await anuladosDelPersonal(fecha).catch(function () { return null; });
      if (g.fecha !== fecha) return;
      g.registros = res.data || [];
      g.fotos = fotos;
      g.anulados = anulados;
      g.error = null;
    } catch (err) {
      if (g.fecha === fecha) g.error = err;
    } finally {
      listo();
      g.cargando = false;
      if (state.vista === "gestores" && g.fecha === fecha) pintarGestores();
    }
  }

  function pintarGestores() {
    var g = state.ges;
    var cuerpo = $("gesCuerpo");
    $("gesSub").textContent = fechaLarga(g.fecha) + " (" + textoCorte() + "). La persona se registra al subir, leyendo el " +
      "código del bus en el celular del conductor" + (state.v17 ? " (si no tiene internet, la registra el conductor con una foto)" : "") +
      ": suma en los pasajeros del viaje, pero su pasaje no se cobra.";
    if (!state.v10) {
      cuerpo.innerHTML = '<p class="caja-error">Falta correr personal_empresa.sql (la versión 10 del SQL de la tarjeta) en Supabase.</p>';
      return;
    }
    if (!g.registros) {
      cuerpo.innerHTML = g.error ? cajaError("No se pudo traer el personal: " + textoError(g.error), "recargar-gestores")
        : '<p class="cargando">Trayendo el personal…</p>';
      return;
    }
    var personas = {}, buses = {};
    g.registros.forEach(function (r) { personas[r.nombre + "|" + r.cargo] = true; buses[r.interno] = true; });
    var sinViaje = g.registros.filter(function (r) { return !r.clave; }).length;
    var porConductor = g.registros.filter(delConductor).length;
    function caja(titulo, grande, chico, tono) {
      return '<div class="total"' + (tono ? ' data-tono="' + tono + '"' : "") + "><span>" + titulo + "</span><strong>" + grande + "</strong>" +
        (chico ? "<small>" + chico + "</small>" : "") + "</div>";
    }
    var html = '<div class="totales">' +
      caja("Registros", g.registros.length, state.v17 ? "se registraron al subir" : "leyeron el código del bus") +
      caja("Personas", Object.keys(personas).length, "distintas") +
      caja("Buses", Object.keys(buses).length, "con alguien de la empresa") +
      caja("Sin viaje", sinViaje, sinViaje ? "no se encontró el viaje: revíselos" : "todos van en un viaje", sinViaje ? "revisa" : "") +
      (state.v17 ? caja("Por el conductor", porConductor, porConductor ? "la persona no tenía internet: mire la foto" : "todos leyeron el código del bus",
        porConductor ? "revisa" : "") : "") +
      "</div>";
    if (!state.revisor) {
      html += '<p class="nota">La foto, la cédula y el lugar solo los ven los despachadores (tarjeta_revisores). Ellos también pueden anular un registro.</p>';
    }
    if (!g.registros.length) {
      html += '<p class="vacio">Nadie de la empresa se registró en los buses este día.</p>';
    } else {
      html += '<div class="tabla-caja"><table><thead><tr><th>Hora</th><th>Bus</th><th>Viaje</th><th>Persona</th>' +
        (state.v17 ? "<th>Cómo</th>" : "") + (state.revisor ? "<th>Foto</th><th>Dónde</th>" : "") +
        (state.revisor && state.v17 ? "<th></th>" : "") + "</tr></thead><tbody>" +
        g.registros.map(function (r) {
          var foto = (g.fotos || {})[r.id_local];
          return '<tr class="fila-link" tabindex="0" data-bus="' + esc(r.interno) + '" data-fecha="' + esc(r.dia) + '">' +
            '<td class="num">' + hora(r.leido_en) + "</td><td><strong>" + esc(r.interno) + "</strong></td>" +
            "<td>" + (r.clave ? "Viaje " + esc(r.viaje) + '<span class="menor">salió ' + hora(r.despacho_en) + "</span>"
              : chip("revisa", "sin viaje") + '<span class="menor">ese bus no tenía un viaje a esa hora</span>') + "</td>" +
            "<td><strong>" + esc(capitalizar(r.nombre || "Sin nombre")) + '</strong><span class="menor">' + esc(capitalizar(r.cargo || "")) + "</span></td>" +
            (state.v17 ? "<td>" + (delConductor(r) ? chipOrigen(r) : '<span class="menor">Leyó el código del bus</span>') + "</td>" : "") +
            (state.revisor ? "<td>" + (selfieDe(foto, r.nombre) || "—") + "</td><td>" + lugarDe(foto) + "</td>" : "") +
            (state.revisor && state.v17 ? "<td>" + botonAnularPersonal(r) + "</td>" : "") + "</tr>";
        }).join("") + "</tbody></table></div>";
    }
    if (g.anulados && g.anulados.length) {
      html += '<h3 class="sub-hoja">Anulados este día (' + g.anulados.length + ")</h3>" +
        '<p class="nota">No cuentan en la tarjeta ni en la movilidad.</p>' +
        '<div class="tabla-caja"><table><thead><tr><th>Hora</th><th>Bus</th><th>Persona</th><th>Cómo</th><th>Lo anuló</th><th>Por qué</th></tr></thead><tbody>' +
        g.anulados.map(function (r) {
          return "<tr><td class=\"num\">" + hora(r.leido_en) + "</td><td><strong>" + esc(r.interno) + "</strong></td>" +
            "<td><strong>" + esc(capitalizar(r.nombre || "Sin nombre")) + '</strong><span class="menor">' + esc(capitalizar(r.cargo || "")) + "</span></td>" +
            "<td>" + (delConductor(r) ? chipOrigen(r) : '<span class="menor">Leyó el código del bus</span>') + "</td>" +
            "<td>" + esc(r.anulada_por || "—") + '<span class="menor">' + esc(momento(r.anulada_en)) + "</span></td>" +
            "<td>" + esc(r.anulada_motivo || "") + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    cuerpo.innerHTML = html;
  }

  // ================================================================ POR CONDUCTOR (sql v15)
  // Pedido del usuario el 22-oct-2026: "en el portal de control necesito saber quién llenó la tarjeta y quién no, de
  // acuerdo al biométrico, los que trabajaron". Trabajaron = los conductores con ENTRADA en asistencias ese día. Cada
  // viaje es de quien diga tarjeta_viajes_conductor (sql v15, la misma regla de la liquidación del portal): el último
  // conductor del bus que marcó entrada antes de que el bus saliera; si nadie había marcado, el del turno programado.
  // Ej. bus 722: el del turno 1 hizo 6 viajes y no llenó ninguno (No llenó); el del turno 2 hizo 5 y llenó los 5
  // (Llenó todo). Como en "Sin llenar", solo cuentan los viajes que ya llegaron.
  var ESTADOS_CON = {
    nada: { orden: 0, tono: "mal", texto: "No llenó" },
    medias: { orden: 1, tono: "revisa", texto: "A medias" },
    camino: { orden: 2, tono: "info", texto: "En camino" },
    sin: { orden: 3, tono: "", texto: "Sin viajes" },
    lleno: { orden: 4, tono: "ok", texto: "Llenó todo" },
  };

  function abrirConductores(fecha) {
    var c = state.con;
    var cambio = c.fecha !== fecha;
    c.fecha = fecha;
    $("conFecha").value = fecha;
    actualizarPestanas();
    if (cambio || !c.personas) {
      c.personas = null;
      c.error = null;
      c.sinFuncion = false;
      pintarConductores();
      cargarConductores();
    } else {
      pintarConductores();
    }
  }

  function sinLaFuncion(err) {
    var m = (err && ((err.code || "") + " " + (err.message || ""))) || "";
    return /PGRST202|could not find the function/i.test(m);
  }

  async function cargarConductores(sola) {
    var c = state.con, fecha = c.fecha;
    var listo = sola ? sinCarga : empezarCarga("Trayendo los conductores del " + fechaLarga(fecha).toLowerCase() + "…");
    c.cargando = true;
    $("conActualizar").disabled = true;
    try {
      var manana = sumarDias(fecha, 1), corte = horaCorte();
      var res = await Promise.all([
        traerTodo(function () { return client.rpc("tarjeta_viajes_conductor", { p_dia: fecha }).order("clave"); })
          .catch(function (err) { return { error: err }; }),
        traerTodo(function () {
          return client.from("v_tarjeta_viajes")
            .select("clave,interno,viaje,sin_despacho,hora_salida,estado_calculo,civica_lectura,pasajeros_conductor,tiquetes_escaneados")
            .eq("dia", fecha).order("clave");
        }),
        traerTodo(function () {
          return client.from("asistencias").select("id,sentido,origen,fecha,hora,colaboradores(dni,nombre,especialidad)")
            .gte("fecha", fecha).lte("fecha", manana).order("fecha").order("hora").order("id");
        }),
        traerTodo(function () {
          return client.from("programacion_turnos").select("dni,vehiculo,turno,base,nombre_programacion,hora_entrada,hora_salida")
            .eq("fecha", fecha).order("vehiculo").order("turno");
        }),
      ]);
      if (c.fecha !== fecha) return;
      if (res[0].error) {
        if (sinLaFuncion(res[0].error)) { c.sinFuncion = true; c.personas = null; c.error = null; return; }
        throw res[0].error;
      }
      c.sinFuncion = false;
      armarConductores(c, res[0], res[1], res[2], res[3], manana, corte);
      c.error = null;
    } catch (err) {
      if (c.fecha === fecha) c.error = err;
    } finally {
      listo();
      c.cargando = false;
      $("conActualizar").disabled = false;
      if (state.vista === "conductores" && c.fecha === fecha) pintarConductores();
    }
  }

  function armarConductores(c, duenos, viajes, marcas, turnos, manana, corte) {
    var porDni = {};
    function cedula(x) { return String(x == null ? "" : x).replace(/\D/g, ""); }
    function persona(dni) {
      return porDni[dni] || (porDni[dni] = { dni: dni, nombre: "", bus: "", turno: null, base: "", prog: "",
        entrada: null, salida: null, viajes: [], programado: false, conductor: false });
    }
    // La programación: su bus, su turno y su base (si tiene dos turnos el mismo día, queda el primero).
    turnos.forEach(function (x) {
      var dni = cedula(x.dni);
      if (!dni || (porDni[dni] && porDni[dni].programado)) return;
      var p = persona(dni);
      p.programado = p.conductor = true;
      p.nombre = x.nombre_programacion || p.nombre;
      p.bus = String(x.vehiculo == null ? "" : x.vehiculo).trim();
      p.turno = x.turno;
      p.base = x.base ? nombreBase(x.base) : SIN_BASE;
      p.prog = String(x.hora_entrada || "").slice(0, 5) + "–" + String(x.hora_salida || "").slice(0, 5);
    });
    // El biométrico: la primera entrada del día y la última salida después de ella (el día va de corte a corte).
    marcas.forEach(function (x) {
      if (x.fecha === manana && String(x.hora) >= corte) return;
      var col = x.colaboradores || {};
      var dni = cedula(col.dni);
      if (!dni) return;
      if (!porDni[dni] && !/conduc/i.test(col.especialidad || "")) return;    // otro cargo: gestores, oficina
      var p = persona(dni);
      p.conductor = true;
      if (!p.nombre) p.nombre = col.nombre || "";
      if (x.sentido === "entrada" && !p.entrada) p.entrada = x;
      else if (x.sentido === "salida" && p.entrada) p.salida = x;
    });
    // Los viajes de cada uno (sql v15).
    var porClave = {};
    viajes.forEach(function (f) { porClave[f.clave] = f; });
    var sinDueno = 0;
    duenos.forEach(function (x) {
      var f = porClave[x.clave];
      if (!f) return;
      var dni = cedula(x.dni);
      if (!dni) { sinDueno++; return; }
      var p = persona(dni);
      p.conductor = true;
      if (!p.nombre) p.nombre = x.nombre || "";
      if (!p.bus) { p.bus = String(f.interno); p.turno = x.turno; }
      p.viajes.push(Object.assign({ segun: x.segun }, f));
    });
    var todas = Object.keys(porDni).map(function (k) { return porDni[k]; }).filter(function (p) { return p.conductor; });
    c.sinMarcaNiViajes = todas.filter(function (p) { return !p.entrada && !p.viajes.length; }).length;
    c.sinDueno = sinDueno;
    c.personas = todas.filter(function (p) { return p.entrada || p.viajes.length; });
    c.personas.forEach(function (p) {
      if (!p.base) p.base = SIN_BASE;
      p.viajes.sort(function (a, b) { return String(a.hora_salida).localeCompare(String(b.hora_salida)); });
      var llegaron = p.viajes.filter(function (f) { return f.estado_calculo !== "en_curso"; });
      var faltan = { "cívica": 0, pasajeros: 0, tiquetes: 0 };
      var llenos = 0, conAlgo = 0;
      llegaron.forEach(function (f) {
        var falta = faltaEnViaje(f);
        falta.forEach(function (k) { faltan[k]++; });
        if (!falta.length) llenos++;
        if (falta.length < 3) conAlgo++;
      });
      p.llegaron = llegaron.length;
      p.llenos = llenos;
      p.faltan = faltan;
      p.enCamino = p.viajes.length - llegaron.length;
      p.estado = !p.viajes.length ? "sin" : !llegaron.length ? "camino" : llenos === llegaron.length ? "lleno"
        : conAlgo === 0 ? "nada" : "medias";
    });
    c.personas.sort(function (a, b) {
      return ESTADOS_CON[a.estado].orden - ESTADOS_CON[b.estado].orden || compararBases(a.base, b.base) ||
        compararInternos(a.bus, b.bus) || n(a.turno) - n(b.turno);
    });
  }

  // "cívica 3 · pasajeros 4 · tiquetes 4" (en cuántos viajes que ya llegaron falta cada cosa)
  function textoFaltanCon(p) {
    var partes = [];
    Object.keys(p.faltan).forEach(function (k) { if (p.faltan[k]) partes.push(k + " " + p.faltan[k]); });
    return partes.join(" · ");
  }

  function horaMarca(x, fecha) {
    if (!x) return "";
    return String(x.hora || "").slice(0, 5) + (x.fecha !== fecha ? " (" + fechaCorta(x.fecha) + ")" : "");
  }

  function conductoresVisibles() {
    var c = state.con;
    return (c.personas || []).filter(function (p) {
      return (!c.base || p.base === c.base) && (!c.estado || p.estado === c.estado);
    });
  }

  function pintarConductores() {
    var c = state.con;
    var cuerpo = $("conCuerpo");
    $("conSub").textContent = fechaLarga(c.fecha) + " (" + textoCorte() + "). Los conductores que marcaron entrada en el " +
      "biométrico y sus viajes: cada viaje es del último conductor del bus que marcó entrada antes de que saliera.";
    $("conExcel").disabled = !c.personas || !c.personas.length;
    $("conEstado").value = c.estado;
    if (c.sinFuncion) {
      cuerpo.innerHTML = '<p class="caja-error">Falta correr tarjeta_viajes_conductor.sql (la versión 15 del SQL de la tarjeta) en Supabase.</p>';
      return;
    }
    if (!c.personas) {
      cuerpo.innerHTML = c.error ? cajaError("No se pudo traer los conductores: " + textoError(c.error), "recargar-conductores")
        : '<p class="cargando">Trayendo los conductores…</p>';
      return;
    }
    var sel = $("conBase"), bases = {};
    c.personas.forEach(function (p) { bases[p.base] = (bases[p.base] || 0) + 1; });
    sel.innerHTML = '<option value="">Todas las bases</option>' + Object.keys(bases).sort(compararBases).map(function (b) {
      return '<option value="' + esc(b) + '">' + esc(b + " · " + bases[b] + (bases[b] === 1 ? " conductor" : " conductores")) + "</option>";
    }).join("");
    sel.value = bases[c.base] ? c.base : "";
    c.base = sel.value;

    var deBase = c.personas.filter(function (p) { return !c.base || p.base === c.base; });
    var cuenta = {};
    deBase.forEach(function (p) { cuenta[p.estado] = (cuenta[p.estado] || 0) + 1; });
    var trabajaron = deBase.filter(function (p) { return p.entrada; }).length;
    var sinEntrada = deBase.filter(function (p) { return !p.entrada; }).length;
    function caja(titulo, grande, chico, tono) {
      return '<div class="total"' + (tono ? ' data-tono="' + tono + '"' : "") + "><span>" + titulo + "</span><strong>" + grande + "</strong>" +
        (chico ? "<small>" + chico + "</small>" : "") + "</div>";
    }
    var html = '<div class="totales">' +
      caja("Trabajaron", trabajaron, "marcaron entrada en el biométrico") +
      caja("No llenaron", cuenta.nada || 0, "ningún viaje que ya llegó", cuenta.nada ? "mal" : "") +
      caja("A medias", cuenta.medias || 0, "les falta algo", cuenta.medias ? "revisa" : "") +
      caja("Llenaron todo", cuenta.lleno || 0, "todos los viajes que ya llegaron", "bien") +
      "</div>";
    var notas = [];
    if (cuenta.camino) notas.push(cuenta.camino + (cuenta.camino === 1 ? " va" : " van") + " en su primer viaje (todavía no cuenta).");
    if (cuenta.sin) notas.push(cuenta.sin + " marcaron entrada y no tienen viajes: no están programados en un bus ese día, o su bus no salió.");
    if (sinEntrada) notas.push(sinEntrada + " manejaron sin marcar entrada: sus viajes salen por el turno programado.");
    if (c.sinDueno) notas.push(c.sinDueno + (c.sinDueno === 1 ? " viaje no tiene conductor" : " viajes no tienen conductor") +
      ": su bus no estaba programado a esa hora.");
    if (notas.length) html += '<p class="nota">' + esc(notas.join(" ")) + "</p>";

    var lista = conductoresVisibles();
    if (!c.personas.length) {
      html += '<p class="vacio">Nadie marcó entrada ni tiene viajes este día.</p>';
    } else if (!lista.length) {
      html += '<p class="vacio">Ningún conductor con ese filtro.</p>';
    } else {
      html += '<div class="tabla-caja"><table><thead><tr><th>Estado</th><th>Conductor</th><th>Bus</th><th>Base</th>' +
        "<th>Biométrico</th><th>Viajes llenos</th><th>Le falta</th></tr></thead><tbody>" +
        lista.map(function (p) {
          var e = ESTADOS_CON[p.estado];
          var enlace = p.bus ? ' class="fila-link" tabindex="0" data-bus="' + esc(p.bus) + '" data-fecha="' + esc(c.fecha) + '"' : "";
          var origen = p.entrada ? ORIGEN_MARCA[p.entrada.origen] || p.entrada.origen || "" : "";
          return "<tr" + enlace + ">" +
            "<td>" + chip(e.tono, e.texto) + "</td>" +
            "<td><strong>" + esc(capitalizar(p.nombre || "Sin nombre")) + "</strong>" +
              (state.revisor ? '<span class="menor">' + esc(p.dni) + "</span>" : "") + "</td>" +
            "<td><strong>" + esc(p.bus || "—") + "</strong>" +
              '<span class="menor">' + (p.turno != null ? "Turno " + esc(p.turno) : "") + (p.prog ? " · " + esc(p.prog) : "") + "</span></td>" +
            "<td>" + esc(p.base) + "</td>" +
            '<td class="num">' + (p.entrada
              ? "Entró " + esc(horaMarca(p.entrada, c.fecha)) + '<span class="menor">' + (origen ? esc(origen) : "") +
                (p.salida ? (origen ? " · " : "") + "salió " + esc(horaMarca(p.salida, c.fecha)) : (origen ? " · " : "") + "sin salida") + "</span>"
              : chip("revisa", "sin entrada")) + "</td>" +
            '<td class="num"><strong>' + (p.viajes.length ? p.llenos + " de " + p.llegaron : "—") + "</strong>" +
              (p.enCamino ? '<span class="menor">+' + p.enCamino + " en camino</span>" : "") + "</td>" +
            "<td>" + (textoFaltanCon(p) ? esc(textoFaltanCon(p)) : "—") + "</td>" +
          "</tr>";
        }).join("") + "</tbody></table></div>";
    }
    cuerpo.innerHTML = html;
  }

  function excelConductores() {
    var c = state.con;
    if (!c.personas || !c.personas.length) return;
    var lista = conductoresVisibles();
    var personas = lista.map(function (p) {
      var x = { "Día": c.fecha, "Base": p.base, "Bus": p.bus, "Turno": p.turno, "Programado": p.prog,
        "Conductor": capitalizar(p.nombre) };
      if (state.revisor) x["Cédula"] = p.dni;
      x["Entrada"] = horaMarca(p.entrada, c.fecha);
      x["Marcó en"] = p.entrada ? ORIGEN_MARCA[p.entrada.origen] || p.entrada.origen || "" : "";
      x["Salida"] = horaMarca(p.salida, c.fecha);
      x["Viajes"] = p.viajes.length;
      x["Ya llegaron"] = p.llegaron;
      x["Llenos"] = p.llenos;
      x["Falta cívica"] = p.faltan["cívica"];
      x["Falta pasajeros"] = p.faltan.pasajeros;
      x["Falta tiquetes"] = p.faltan.tiquetes;
      x["Estado"] = ESTADOS_CON[p.estado].texto;
      return x;
    });
    var viajes = [];
    lista.forEach(function (p) {
      p.viajes.forEach(function (f) {
        var falta = faltaEnViaje(f);
        viajes.push({ "Bus": p.bus || f.interno, "Viaje": f.sin_despacho ? "sin despacho" : f.viaje, "Salió": hora(f.hora_salida),
          "Conductor": capitalizar(p.nombre), "Turno": p.turno, "Según": f.segun === "marca" ? "biométrico" : "programación",
          "Cívica": f.civica_lectura, "Pasajeros": f.pasajeros_conductor, "Tiquetes": f.tiquetes_escaneados,
          "Estado": f.estado_calculo === "en_curso" ? "en camino" : falta.length ? "falta " + listaY(falta) : "lleno" });
      });
    });
    var libro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(libro, hojaDe(personas, { Conductor: 34 }), "Por conductor");
    XLSX.utils.book_append_sheet(libro, hojaDe(viajes.length ? viajes : [{ "Viajes": "Ninguno" }], { Conductor: 34 }), "Viajes");
    XLSX.writeFile(libro, "por_conductor_" + c.fecha + ".xlsx");
  }

  // ================================================================ ALISTAMIENTO (sql v16)
  // Pedido del usuario el 22-oct-2026: integrar la app de alistamiento, la revisión diaria del bus que va a la
  // Supertransporte por GESMOVIL ("va atada a todo"). Es una por placa y por día calendario. El bus sale de la flota
  // por la placa: la misma lista que ve el conductor en el formulario ("KTO059 — interno 708"), y él escoge por el
  // interno. Lo leen control_alistamientos y control_alistamiento_detalle (almacentro/enturnes/sql/
  // control_alistamientos.sql); las tablas del SICOV no se tocan. Se ve en el Día (columna y filtro), en la tarjeta del
  // bus (los 40 puntos), en la pestaña Alistamiento, y el aviso "Salió sin alistamiento": el bus hizo su primer
  // despacho sin tenerlo, o lo hizo después de salir. Ej. 22-oct: el 723 alistó a las 2:33 y salió a las 2:56 (bien).
  // Lo que el conductor declara de descanso y alcohol (dato de salud) solo lo ven los despachadores.
  var ESTADOS_ALIST = {
    salio: { orden: 0, tono: "mal", texto: "Salió sin alistamiento" },
    novedad: { orden: 1, tono: "revisa", texto: "Con novedad" },
    falta: { orden: 2, tono: "info", texto: "Falta" },
    ok: { orden: 3, tono: "ok", texto: "Hecho" },
    nosalio: { orden: 4, tono: "", texto: "No salió" },
  };
  var alistGuardado = {};                     // fecha -> { t, promesa }

  function normPlaca(p) { return String(p || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); }

  // { sinFuncion, lista, porBus, porPlaca } de ese día. Sin el SQL v16: sinFuncion y nada más.
  function traerAlistamientos(fecha, fresco) {
    var g = alistGuardado[fecha];
    var vida = fecha === diaDeHoy() ? cfg.REFRESCO_MS || 120000 : 30 * 60 * 1000;
    if (g && !fresco && Date.now() - g.t < vida) return g.promesa;
    var promesa = conTiempo(client.rpc("control_alistamientos", { p_desde: fecha, p_hasta: fecha })).then(function (r) {
      if (r.error) {
        if (sinLaFuncion(r.error)) return { sinFuncion: true, lista: [], porBus: {}, porPlaca: {} };
        throw r.error;
      }
      var al = { sinFuncion: false, lista: r.data || [], porBus: {}, porPlaca: {} };
      // Vienen en orden de hora: si un bus tiene dos placas y las dos se alistaron, cuenta la primera.
      al.lista.forEach(function (a) {
        var k = String(a.interno || "").trim();
        if (k && !al.porBus[k]) al.porBus[k] = a;
        al.porPlaca[normPlaca(a.placa)] = a;
      });
      return al;
    });
    alistGuardado[fecha] = { t: Date.now(), promesa: promesa };
    promesa.catch(function () { if (alistGuardado[fecha] && alistGuardado[fecha].promesa === promesa) delete alistGuardado[fecha]; });
    return promesa;
  }

  function alistDe(al, interno, placa) {
    if (!al || al.sinFuncion) return null;
    return al.porBus[String(interno).trim()] || (placa && al.porPlaca[normPlaca(placa)]) || null;
  }

  // La hora del primer despacho del bus (los viajes sin despacho no cuentan: no fue una salida oficial).
  function primerDespacho(filas, interno) {
    var primero = null;
    (filas || []).forEach(function (f) {
      if (String(f.interno).trim() !== String(interno).trim() || f.sin_despacho) return;
      var t = f.hora_salida || f.despacho_en;
      if (t && (!primero || Date.parse(t) < Date.parse(primero))) primero = t;
    });
    return primero;
  }

  // ok / novedad (hecho antes de salir), salio (salió sin tenerlo, o lo hizo después), falta (hoy: ni salió ni lo
  // tiene; todavía puede salir), nosalio (otro día: ni salió ni lo tiene, no hacía falta).
  function estadoAlist(a, salida, fecha) {
    if (a && (!salida || Date.parse(a.registrado_en) <= Date.parse(salida))) {
      return { tipo: a.estado === "CON_NOVEDAD" ? "novedad" : "ok", a: a, salida: salida };
    }
    if (salida) return { tipo: "salio", a: a, salida: salida };
    return { tipo: fecha === diaDeHoy() ? "falta" : "nosalio", a: null, salida: null };
  }

  function textoNovedadAlist(a) {
    if (!a) return "";
    var partes = [];
    if (a.fallas) partes.push(a.fallas === 1 ? "1 punto con falla" : a.fallas + " puntos con falla");
    if (a.autorreporte_no) partes.push("declaró que no está en condiciones");
    if (!partes.length && a.estado === "CON_NOVEDAD") partes.push("novedad del conductor");
    return partes.join(" · ");
  }

  // "03:40 · KTO059" / "lo hizo 06:29, salió 05:10" / "salió 05:10"
  function detalleAlist(e) {
    if (e.tipo === "salio") return e.a ? "lo hizo " + hora(e.a.registrado_en) + ", salió " + hora(e.salida) : "salió " + hora(e.salida);
    if (!e.a) return "";
    return hora(e.a.registrado_en) + " · " + e.a.placa + (e.tipo === "novedad" ? " · " + textoNovedadAlist(e.a) : "");
  }

  function celdaAlist(e) {
    if (!e) return "—";
    var x = ESTADOS_ALIST[e.tipo];
    return chip(x.tono, x.texto) + (detalleAlist(e) ? '<span class="menor">' + esc(detalleAlist(e)) + "</span>" : "");
  }

  // El cuadro de arriba del Día: cuántos buses lo tienen y cuántos salieron sin él.
  function totalAlist(buses) {
    var con = buses.filter(function (r) { return r.alist; });
    if (!con.length) return "";
    var cuenta = { ok: 0, novedad: 0, salio: 0, falta: 0, nosalio: 0 };
    con.forEach(function (r) { cuenta[r.alist.tipo]++; });
    con = con.filter(function (r) { return r.alist.tipo !== "nosalio"; });
    var hechos = cuenta.ok + cuenta.novedad;
    var chico = [];
    if (cuenta.salio) chico.push(cuenta.salio === 1 ? "1 salió sin alistamiento" : cuenta.salio + " salieron sin alistamiento");
    if (cuenta.novedad) chico.push(cuenta.novedad + " con novedad");
    if (cuenta.falta) chico.push(cuenta.falta + " sin salir todavía");
    return '<div class="total" data-tono="' + (cuenta.salio ? "mal" : cuenta.novedad ? "revisa" : "bien") + '"><span>Alistamiento</span><strong>' +
      hechos + " de " + con.length + "</strong><small>" + esc(chico.join(" · ") || "todos antes de salir") + "</small></div>";
  }

  // Los 40 puntos de un alistamiento (control_alistamiento_detalle), agrupados como en el formulario.
  function traerDetalleAlist(id) {
    return conTiempo(client.rpc("control_alistamiento_detalle", { p_id: id })).then(function (r) {
      if (r.error) throw r.error;
      return r.data || [];
    });
  }

  // El bloque de la tarjeta del bus.
  function bloqueAlistamiento(b) {
    if (!b.alistDatos || b.alistDatos.sinFuncion) return "";
    var e = estadoAlist(b.alist, primerDespacho(b.filas, b.interno), b.fecha);
    var a = e.a;
    var x = ESTADOS_ALIST[e.tipo];
    var html = '<div class="registro alist-bloque" data-tono="' + x.tono + '"><div class="registro-cabeza"><b>Alistamiento del día</b>' +
      chip(x.tono, x.texto) + "</div>";
    if (!a) {
      html += '<p class="nota">' + (e.tipo === "salio"
        ? "El bus hizo su primer despacho a las " + esc(hora(e.salida)) + " y no tiene el alistamiento de este día."
        : e.tipo === "falta" ? "Todavía no tiene el alistamiento de hoy." : "No tiene alistamiento ni despachos este día.") + "</p></div>";
      return html;
    }
    var datos = ["Hecho a las " + hora(a.registrado_en), "placa " + a.placa,
      "lo registró " + capitalizar(a.conductor_nombre || "") + (state.revisor && a.conductor_cedula ? " (CC " + a.conductor_cedula + ")" : "")];
    if (a.kilometraje != null) datos.push("km " + miles(a.kilometraje));
    if (e.salida) datos.push("primer despacho " + hora(e.salida));
    html += "<p>" + esc(datos.join(" · ")) + "</p>";
    if (e.tipo === "salio") html += '<p class="aviso-programa">Lo hizo después de salir: el bus salió a las ' + esc(hora(e.salida)) + ".</p>";
    if (a.autorreporte_no) {
      html += '<p class="aviso-programa">El conductor declaró que no está en condiciones para operar (descanso o alcohol y sustancias)' +
        (a.apto_observacion ? ": “" + esc(a.apto_observacion) + "”" : "") + ".</p>";
    }
    if (a.observaciones) html += "<p><b>Observaciones:</b> " + esc(a.observaciones) + "</p>";
    var det = b.alistDetalle;
    if (det === "error") {
      html += '<p class="nota">No se pudieron traer los puntos revisados.</p>';
    } else if (!det) {
      html += '<p class="cargando">Trayendo los puntos revisados…</p>';
    } else {
      var malos = det.filter(function (p) { return !p.conforme; });
      if (malos.length) {
        html += '<ul class="alist-fallas">' + malos.map(function (p) {
          return "<li><strong>" + esc(p.descripcion) + "</strong>" + (p.grupo ? " · " + esc(p.grupo) : "") +
            (p.observacion ? ': “' + esc(p.observacion) + "”" : "") + "</li>";
        }).join("") + "</ul>";
      }
      var grupos = [];
      det.forEach(function (p) {
        var g = grupos.filter(function (x) { return x.nombre === (p.grupo || "Otros"); })[0];
        if (!g) grupos.push(g = { nombre: p.grupo || "Otros", puntos: [] });
        g.puntos.push(p);
      });
      html += '<details class="alist-puntos"><summary>Los ' + det.length + " puntos revisados" +
        (malos.length ? " · " + malos.length + " con falla" : " · todos sin novedad") + "</summary>" +
        grupos.map(function (g) {
          return "<h4>" + esc(g.nombre) + '</h4><ul class="alist-lista">' + g.puntos.map(function (p) {
            return '<li data-conforme="' + p.conforme + '"><span aria-hidden="true">' + (p.conforme ? "✓" : "✕") + "</span>" +
              esc(p.descripcion) + (p.observacion ? ' <span class="menor">' + esc(p.observacion) + "</span>" : "") + "</li>";
          }).join("") + "</ul>";
        }).join("") + "</details>";
    }
    return html + "</div>";
  }

  // ---- la pestaña Alistamiento: todos los buses del día
  function abrirAlistamiento(fecha) {
    var s = state.alist;
    var cambio = s.fecha !== fecha;
    s.fecha = fecha;
    $("alistFecha").value = fecha;
    actualizarPestanas();
    if (cambio || !s.buses) {
      s.buses = null;
      s.error = null;
      pintarAlistamiento();
      cargarAlistamiento();
    } else {
      pintarAlistamiento();
    }
  }

  async function cargarAlistamiento(sola) {
    var s = state.alist, fecha = s.fecha;
    var listo = sola ? sinCarga : empezarCarga("Trayendo los alistamientos del " + fechaLarga(fecha).toLowerCase() + "…");
    s.cargando = true;
    $("alistActualizar").disabled = true;
    try {
      var res = await Promise.all([
        traerAlistamientos(fecha, true),
        traerTodo(function () {
          return client.from("tarjeta_viajes").select("clave,interno,despacho_en,sin_despacho").eq("dia", fecha).order("clave");
        }),
        traerTodo(function () { return client.from("tarjeta_buses_dia").select("interno,placa").eq("dia", fecha).order("interno"); })
          .catch(function () { return []; }),
        traerBases(fecha, fecha).catch(function () { return null; }),
      ]);
      if (s.fecha !== fecha) return;
      var al = res[0];
      s.sinFuncion = al.sinFuncion;
      if (al.sinFuncion) { s.buses = []; s.error = null; return; }
      var buses = {};
      function bus(interno) {
        var k = String(interno || "").trim();
        return buses[k] || (buses[k] = { interno: k, placa: "", viajes: 0, base: baseEn(res[3], k, fecha) || SIN_BASE });
      }
      res[2].forEach(function (x) { if (x.interno !== "PRUEBA") bus(x.interno).placa = x.placa || ""; });
      res[1].forEach(function (f) { if (f.interno !== "PRUEBA") bus(f.interno).viajes++; });
      al.lista.forEach(function (a) { if (a.interno) bus(a.interno); });
      s.buses = Object.keys(buses).filter(Boolean).map(function (k) {
        var r = buses[k];
        r.e = estadoAlist(alistDe(al, k, r.placa), primerDespacho(res[1], k), fecha);
        return r;
      }).sort(function (a, b) { return ESTADOS_ALIST[a.e.tipo].orden - ESTADOS_ALIST[b.e.tipo].orden || compararInternos(a.interno, b.interno); });
      // Las placas alistadas que no son de ningún bus de la flota (el conductor no pudo escoger otra cosa, pero por si acaso).
      s.sueltos = al.lista.filter(function (a) { return !a.interno; });
      s.cargadoEn = Date.now();
      s.error = null;
      // Los puntos con falla de los que tienen novedad, para verlos sin abrir cada bus.
      var conFallas = al.lista.filter(function (a) { return a.fallas; });
      s.fallas = {};
      await Promise.all(conFallas.map(function (a) {
        return traerDetalleAlist(a.id).then(function (det) {
          s.fallas[a.id] = det.filter(function (p) { return !p.conforme; });
        }).catch(function () {});
      }));
    } catch (err) {
      if (s.fecha === fecha) s.error = err;
    } finally {
      listo();
      s.cargando = false;
      $("alistActualizar").disabled = false;
      if (state.vista === "alistamiento" && s.fecha === fecha) pintarAlistamiento();
    }
  }

  function alistVisibles() {
    var s = state.alist;
    return (s.buses || []).filter(function (r) { return (!s.base || r.base === s.base) && (!s.estado || r.e.tipo === s.estado); });
  }

  function textoFallas(a) {
    var lista = a && (state.alist.fallas || {})[a.id];
    if (!lista || !lista.length) return "";
    return lista.map(function (p) { return p.descripcion + (p.observacion ? " (" + p.observacion + ")" : ""); }).join(" · ");
  }

  function pintarAlistamiento() {
    var s = state.alist;
    var cuerpo = $("alistCuerpo");
    $("alistSub").textContent = fechaLarga(s.fecha) + ". La revisión diaria de cada bus (la app de alistamiento, que va a la " +
      "Supertransporte por GESMOVIL): uno por bus y por día, antes del primer despacho.";
    $("alistExcel").disabled = !s.buses || !s.buses.length;
    $("alistEstado").value = s.estado;
    if (s.sinFuncion) {
      cuerpo.innerHTML = '<p class="caja-error">Falta correr control_alistamientos.sql (la versión 16 del SQL de la tarjeta) en Supabase.</p>';
      return;
    }
    if (!s.buses) {
      cuerpo.innerHTML = s.error ? cajaError("No se pudo traer el alistamiento: " + textoError(s.error), "recargar-alistamiento")
        : '<p class="cargando">Trayendo los alistamientos…</p>';
      return;
    }
    var sel = $("alistBase"), bases = {};
    s.buses.forEach(function (r) { bases[r.base] = (bases[r.base] || 0) + 1; });
    sel.innerHTML = '<option value="">Todas las bases</option>' + Object.keys(bases).sort(compararBases).map(function (b) {
      return '<option value="' + esc(b) + '">' + esc(b + " · " + bases[b] + (bases[b] === 1 ? " bus" : " buses")) + "</option>";
    }).join("");
    sel.value = bases[s.base] ? s.base : "";
    s.base = sel.value;
    var deBase = s.buses.filter(function (r) { return !s.base || r.base === s.base; });
    var cuenta = { ok: 0, novedad: 0, salio: 0, falta: 0, nosalio: 0 };
    deBase.forEach(function (r) { cuenta[r.e.tipo]++; });
    var esHoy = s.fecha === diaDeHoy();
    function caja(titulo, grande, chico, tono) {
      return '<div class="total"' + (tono ? ' data-tono="' + tono + '"' : "") + "><span>" + titulo + "</span><strong>" + grande + "</strong>" +
        (chico ? "<small>" + chico + "</small>" : "") + "</div>";
    }
    var html = '<div class="totales">' +
      caja("Buses", deBase.length - cuenta.nosalio, cuenta.nosalio ? "salieron o lo tienen · " + cuenta.nosalio + " no salieron" : "salieron o lo tienen") +
      caja("Hechos antes de salir", cuenta.ok + cuenta.novedad, cuenta.novedad ? cuenta.novedad + " con novedad" : "sin novedades", "bien") +
      caja("Salieron sin alistamiento", cuenta.salio, "o lo hicieron después de salir", cuenta.salio ? "mal" : "") +
      caja("Con novedad", cuenta.novedad, "fallas en el bus o el conductor", cuenta.novedad ? "revisa" : "") +
      (esHoy ? caja("Faltan", cuenta.falta, "no han salido ni lo tienen", cuenta.falta ? "revisa" : "") : "") +
      "</div>";
    if (s.sueltos && s.sueltos.length) {
      html += '<p class="nota">' + esc(s.sueltos.length + (s.sueltos.length === 1 ? " alistamiento con una placa" : " alistamientos con placas") +
        " que no están en la flota: " + s.sueltos.map(function (a) { return a.placa; }).join(", ") + ".") + "</p>";
    }
    var lista = alistVisibles();
    if (!s.buses.length) {
      html += '<p class="vacio">Nadie ha hecho el alistamiento y ningún bus ha salido este día.</p>';
    } else if (!lista.length) {
      html += '<p class="vacio">Ningún bus con ese filtro.</p>';
    } else {
      html += '<div class="tabla-caja"><table><thead><tr><th>Estado</th><th>Bus</th><th>Base</th><th>Alistamiento</th>' +
        "<th>Primer despacho</th><th>Lo registró</th><th>Novedades</th></tr></thead><tbody>" +
        lista.map(function (r) {
          var a = r.e.a, x = ESTADOS_ALIST[r.e.tipo];
          var tarde = r.e.tipo === "salio" && a ? Math.round((Date.parse(a.registrado_en) - Date.parse(r.e.salida)) / 60000) : null;
          var nov = a ? [tarde != null ? "lo hizo " + (tarde === 1 ? "1 minuto" : tarde + " minutos") + " después del despacho" : "",
            textoNovedadAlist(a), textoFallas(a), a.autorreporte_no && a.apto_observacion ? "“" + a.apto_observacion + "”" : "",
            a.observaciones ? "Obs.: " + a.observaciones : ""].filter(Boolean).join(" · ") : "";
          return '<tr class="fila-link" tabindex="0" data-bus="' + esc(r.interno) + '" data-fecha="' + esc(s.fecha) + '">' +
            "<td>" + chip(x.tono, x.texto) + "</td>" +
            '<td><span class="bus-num">' + esc(r.interno) + '</span><span class="menor">' + esc(a ? a.placa : r.placa) + "</span></td>" +
            "<td>" + esc(r.base) + "</td>" +
            '<td class="num">' + (a ? "<strong>" + esc(hora(a.registrado_en)) + "</strong>" +
              (a.kilometraje != null ? '<span class="menor">km ' + esc(miles(a.kilometraje)) + "</span>" : "") : "—") + "</td>" +
            '<td class="num">' + (r.e.salida ? esc(hora(r.e.salida)) : r.viajes ? "sin despacho" : "—") + "</td>" +
            "<td>" + (a ? esc(capitalizar(a.conductor_nombre || "")) + (state.revisor && a.conductor_cedula ? '<span class="menor">' + esc(a.conductor_cedula) + "</span>" : "") : "—") + "</td>" +
            '<td class="obs">' + (nov ? esc(nov) : "—") + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    html += '<p class="pie">' + (s.cargadoEn ? "Actualizado a las " + fmtHora.format(new Date(s.cargadoEn)) + ". " : "") +
      "Salió sin alistamiento = el bus hizo su primer despacho sin tenerlo, o lo hizo después de salir. Es uno por bus y por día " +
      "(lo hace el primer conductor). Toque un bus para ver los puntos revisados." +
      (state.revisor ? " Lo que declara el conductor de descanso y alcohol solo lo ven los despachadores." : "") + "</p>";
    cuerpo.innerHTML = html;
  }

  function excelAlistamiento() {
    var s = state.alist;
    if (!s.buses || !s.buses.length) return;
    var lista = alistVisibles();
    var filas = lista.map(function (r) {
      var a = r.e.a;
      var x = { "Día": s.fecha, "Base": r.base, "Bus": r.interno, "Placa": a ? a.placa : r.placa, "Estado": ESTADOS_ALIST[r.e.tipo].texto,
        "Alistamiento": a ? hora(a.registrado_en) : "", "Primer despacho": r.e.salida ? hora(r.e.salida) : "",
        "Lo registró": a ? capitalizar(a.conductor_nombre || "") : "" };
      if (state.revisor) x["Cédula"] = a ? a.conductor_cedula || "" : "";
      x["Km"] = a && a.kilometraje != null ? a.kilometraje : "";
      x["Puntos"] = a ? a.puntos : "";
      x["Con falla"] = a ? a.fallas : "";
      if (state.revisor) x["Declaró no estar en condiciones"] = a && a.autorreporte_no ? "Sí" : "";
      x["Observaciones"] = a ? a.observaciones || "" : "";
      return x;
    });
    var fallas = [];
    lista.forEach(function (r) {
      var a = r.e.a;
      ((a && (s.fallas || {})[a.id]) || []).forEach(function (p) {
        fallas.push({ "Bus": r.interno, "Placa": a.placa, "Hora": hora(a.registrado_en), "Grupo": p.grupo || "", "Punto": p.descripcion,
          "Lo que encontró": p.observacion || "" });
      });
    });
    var libro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(libro, hojaDe(filas, { "Lo registró": 34, Observaciones: 40 }), "Alistamiento");
    XLSX.utils.book_append_sheet(libro, hojaDe(fallas.length ? fallas : [{ "Fallas": "Ninguna" }], { Punto: 40, "Lo que encontró": 40 }), "Fallas");
    XLSX.writeFile(libro, "alistamiento_" + s.fecha + ".xlsx");
  }

  // ================================================================ PREOPERACIONAL de las rutas: los avisos y quién revisó
  // Pedido del usuario el 13-dic-2026: "¿es posible saber cuándo un despachador ve la notificación?" → "las dos" (en el
  // Portal de Documentos y aquí). Zamora, Aranjuez y la 313 hacen la preoperacional en el Portal de Documentos; al
  // guardarla, a los celulares de los despachadores de esa ruta les llega un aviso. Aquí se ve, por preoperacional y por
  // despachador: cuándo le llegó el aviso, cuándo lo tocó, si lo quitó sin abrirlo y cuándo abrió el checklist (revisada).
  // Ningún celular cuenta si la persona solo MIRÓ el aviso sin tocarlo. Lo lee control_preop_seguimiento
  // (20261213150000_preop_seguimiento.sql), que SOLO LEE. Sin cédulas ni nombres de conductores.
  var RUTAS_PREOP_CORTAS = { "ZAMORA": "Zamora", "ARANJUEZ - GUADALUPE": "Aranjuez", "TERMINAL 313 (TERMINAL - TERMINAL)": "313" };
  function rutaPreop(r) { return RUTAS_PREOP_CORTAS[r] || capitalizar(r || ""); }
  var ESTADOS_PREOP = { OK: { tono: "ok", texto: "OK" }, ALERTA: { tono: "revisa", texto: "Con fallas" }, CRITICO: { tono: "mal", texto: "No apta" } };
  function minutosPreop(a, b) { return a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 60000) : null; }
  function textoMinutos(m) {
    if (m == null) return "";
    if (m < 1) return "menos de 1 min";
    return m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60 ? (m % 60) + " min" : "");
  }
  function medianaDe(xs) {
    if (!xs.length) return null;
    var s = xs.slice().sort(function (a, b) { return a - b; }), k = Math.floor(s.length / 2);
    return s.length % 2 ? s[k] : Math.round((s[k - 1] + s[k]) / 2);
  }
  function primeraDe(lista, campo) {
    return lista.reduce(function (a, c) { return c[campo] && (!a || c[campo] < a[campo]) ? c : a; }, null);
  }

  function armarPreop(d) {
    var preops = (d.preops || []).map(function (p) {
      var cuentas = p.cuentas || [];
      var rev = primeraDe(cuentas, "reviso"), lle = primeraDe(cuentas, "llego"), toc = primeraDe(cuentas, "toco");
      return {
        id: p.id, ruta: p.ruta, fecha: p.fecha, hecha: p.hecha_en, placa: p.placa || "", interno: p.interno || "",
        estado: p.estado, aviso: p.aviso, cuentas: cuentas,
        llego: lle ? lle.llego : null, toco: toc ? toc.toco : null,
        borro: cuentas.some(function (c) { return c.borro && !c.toco && !c.reviso; }),
        revision: rev ? { en: rev.reviso, nombre: rev.nombre } : null,
        minRevisar: rev ? minutosPreop(p.hecha_en, rev.reviso) : null,
      };
    });
    return { preops: preops, despachadores: d.despachadores || [], rutas: d.rutas || [] };
  }

  function abrirPreop(fecha) {
    var s = state.preop;
    var cambio = s.fecha !== fecha;
    s.fecha = fecha;
    $("preopFecha").value = fecha;
    actualizarPestanas();
    if (cambio || !s.datos) {
      s.datos = null;
      s.error = null;
      pintarPreop();
      cargarPreop();
    } else {
      pintarPreop();
    }
  }

  async function cargarPreop(sola) {
    var s = state.preop, fecha = s.fecha;
    var listo = sola ? sinCarga : empezarCarga("Trayendo las preoperacionales del " + fechaLarga(fecha).toLowerCase() + "…");
    s.cargando = true;
    $("preopActualizar").disabled = true;
    try {
      var r = await conTiempo(client.rpc("control_preop_seguimiento", { p_desde: fecha, p_hasta: fecha }));
      if (s.fecha !== fecha) return;
      if (r.error) {
        if (sinLaFuncion(r.error)) { s.sinFuncion = true; s.datos = null; s.error = null; return; }
        throw r.error;
      }
      s.sinFuncion = false;
      s.datos = armarPreop(r.data || {});
      s.cargadoEn = Date.now();
      s.error = null;
    } catch (err) {
      if (s.fecha === fecha) { s.error = err; s.sinFuncion = false; }
    } finally {
      listo();
      s.cargando = false;
      $("preopActualizar").disabled = false;
      if (state.vista === "preoperacional" && s.fecha === fecha) pintarPreop();
    }
  }

  function preopDeRuta() {
    var s = state.preop;
    return (s.datos ? s.datos.preops : []).filter(function (p) { return !s.ruta || p.ruta === s.ruta; });
  }
  function preopVisibles() {
    var f = state.preop.filtro;
    return preopDeRuta().filter(function (p) {
      if (f === "sin_revisar") return !p.revision;
      if (f === "fallas") return p.estado !== "OK";
      if (f === "sin_aviso") return !(p.aviso && p.aviso.enviados > 0);
      return true;
    });
  }

  function celdaAviso(p) {
    var a = p.aviso;
    if (!a) return '<span class="menor">—</span>';
    if (a.enviados > 0) return esc("A " + a.enviados + (a.enviados === 1 ? " celular" : " celulares")) +
      (a.fallidos ? '<span class="menor">' + esc(a.fallidos + " no salió") + "</span>" : "");
    if (a.celulares > 0) return chip("mal", "No salió");
    return chip("revisa", "Nadie con avisos");
  }

  // Una línea por despachador: "Nombre 6:31".
  function lineasCuentas(p, campo, conMinutos) {
    var con = p.cuentas.filter(function (c) { return c[campo]; });
    if (!con.length) return "—";
    var varias = p.cuentas.length > 1;
    return con.map(function (c) {
      var m = conMinutos ? minutosPreop(p.hecha, c[campo]) : null;
      return "<strong>" + esc(hora(c[campo])) + "</strong>" +
        (varias || conMinutos ? '<span class="menor">' + esc([varias ? c.nombre : "", m != null ? textoMinutos(m) + " después" : ""]
          .filter(Boolean).join(" · ")) + "</span>" : "");
    }).join("");
  }

  function pintarPreop() {
    var s = state.preop;
    var cuerpo = $("preopCuerpo");
    $("preopSub").textContent = fechaLarga(s.fecha) + ". Las preoperacionales de las rutas (Portal de Documentos): cuándo le " +
      "llegó el aviso a cada despachador, cuándo lo tocó y cuándo abrió el checklist.";
    $("preopExcel").disabled = !s.datos || !s.datos.preops.length;
    $("preopFiltro").value = s.filtro;
    if (s.sinFuncion) {
      cuerpo.innerHTML = '<p class="caja-error">Falta correr 20261213150000_preop_seguimiento.sql en Supabase.</p>';
      return;
    }
    if (!s.datos) {
      cuerpo.innerHTML = s.error ? cajaError("No se pudo traer la preoperacional: " + textoError(s.error), "recargar-preop")
        : '<p class="cargando">Trayendo las preoperacionales…</p>';
      return;
    }
    var sel = $("preopRuta"), cuenta = {};
    s.datos.rutas.forEach(function (r) { cuenta[r] = 0; });
    s.datos.preops.forEach(function (p) { cuenta[p.ruta] = (cuenta[p.ruta] || 0) + 1; });
    sel.innerHTML = '<option value="">Todas las rutas</option>' + Object.keys(cuenta).map(function (r) {
      return '<option value="' + esc(r) + '">' + esc(rutaPreop(r) + " · " + cuenta[r]) + "</option>";
    }).join("");
    sel.value = cuenta[s.ruta] != null ? s.ruta : "";
    s.ruta = sel.value;

    var deRuta = preopDeRuta();
    var revisadas = deRuta.filter(function (p) { return p.revision; });
    var tiempos = revisadas.map(function (p) { return p.minRevisar; }).filter(function (m) { return m != null && m >= 0; });
    var med = medianaDe(tiempos);
    var conAviso = deRuta.filter(function (p) { return p.aviso && p.aviso.enviados > 0; });
    var desp = s.datos.despachadores.filter(function (x) { return !s.ruta || (x.rutas || []).indexOf(s.ruta) >= 0; });
    var celulares = desp.reduce(function (a, x) { return a + (x.celulares || []).length; }, 0);
    var sinActivar = desp.filter(function (x) { return !(x.celulares || []).length; }).length;
    var sinRevisar = deRuta.length - revisadas.length;
    function caja(titulo, grande, chico, tono) {
      return '<div class="total"' + (tono ? ' data-tono="' + tono + '"' : "") + "><span>" + titulo + "</span><strong>" + grande + "</strong>" +
        (chico ? "<small>" + chico + "</small>" : "") + "</div>";
    }
    var porRuta = s.ruta ? "" : Object.keys(cuenta).map(function (r) { return rutaPreop(r) + " " + cuenta[r]; }).join(" · ");
    var html = '<div class="totales">' +
      caja("Preoperacionales", deRuta.length, esc(porRuta || "las hizo el conductor")) +
      caja("Revisadas", revisadas.length, deRuta.length ? Math.round(100 * revisadas.length / deRuta.length) + " % · abrieron el checklist" : "", revisadas.length ? "bien" : "") +
      caja("Sin revisar", sinRevisar, "nadie abrió el checklist", sinRevisar ? "revisa" : "") +
      caja("Tiempo para revisar", med != null ? esc(textoMinutos(med)) : "—", tiempos.length ? "la mitad, en menos de eso" : "") +
      caja("Avisos que salieron", conAviso.length, esc(celulares + (celulares === 1 ? " celular" : " celulares") + " con avisos" +
        (sinActivar ? " · " + sinActivar + (sinActivar === 1 ? " despachador" : " despachadores") + " sin activar" : "")), celulares ? "" : "mal") +
      "</div>";

    // Los despachadores: cuántos celulares tienen los avisos y qué hicieron este día.
    if (desp.length) {
      html += '<h2 class="seccion-titulo">Despachadores</h2><div class="tabla-caja"><table><thead><tr><th>Despachador</th><th>Ruta</th>' +
        "<th>Celulares con avisos</th><th>Le llegaron</th><th>Tocó el aviso</th><th>Revisó</th><th>Tiempo para revisar</th></tr></thead><tbody>" +
        desp.map(function (x) {
          var suyas = deRuta.filter(function (p) { return (x.rutas || []).indexOf(p.ruta) >= 0; });
          var marcas = suyas.map(function (p) {
            return { p: p, c: p.cuentas.filter(function (c) { return c.clave === x.clave; })[0] || null };
          });
          var lle = marcas.filter(function (m) { return m.c && m.c.llego; }).length;
          var toc = marcas.filter(function (m) { return m.c && m.c.toco; }).length;
          var rev = marcas.filter(function (m) { return m.c && m.c.reviso; });
          var medX = medianaDe(rev.map(function (m) { return minutosPreop(m.p.hecha, m.c.reviso); }).filter(function (v) { return v != null && v >= 0; }));
          var cels = x.celulares || [];
          return "<tr><td><strong>" + esc(x.nombre) + "</strong></td>" +
            "<td>" + esc((x.rutas || []).map(rutaPreop).join(", ")) + "</td>" +
            "<td>" + (cels.length ? cels.map(function (c) {
              return esc(c.dispositivo || "Celular") + '<span class="menor">' + esc("desde " + momento(c.desde) +
                (c.ultimo_envio ? " · último aviso " + momento(c.ultimo_envio) : "") + (c.ultimo_error ? " · falló: " + c.ultimo_error : "")) + "</span>";
            }).join("") : chip("mal", "No ha activado los avisos")) + "</td>" +
            '<td class="num">' + (suyas.length ? lle + " de " + suyas.length : "—") + "</td>" +
            '<td class="num">' + (suyas.length ? toc + " de " + suyas.length : "—") + "</td>" +
            '<td class="num">' + (suyas.length ? rev.length + " de " + suyas.length : "—") + "</td>" +
            '<td class="num">' + (medX != null ? esc(textoMinutos(medX)) : "—") + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }

    var lista = preopVisibles();
    html += '<h2 class="seccion-titulo">Cada preoperacional</h2>';
    if (!deRuta.length) {
      html += '<p class="vacio">Ningún conductor ha hecho la preoperacional este día.</p>';
    } else if (!lista.length) {
      html += '<p class="vacio">Ninguna preoperacional con ese filtro.</p>';
    } else {
      html += '<div class="tabla-caja"><table><thead><tr><th>Hora</th><th>Ruta</th><th>Bus</th><th>Estado</th><th>Aviso</th>' +
        "<th>Le llegó</th><th>Lo tocó</th><th>Revisada</th></tr></thead><tbody>" +
        lista.map(function (p) {
          var e = ESTADOS_PREOP[p.estado] || { tono: "", texto: p.estado || "—" };
          var borrados = p.cuentas.filter(function (c) { return c.borro && !c.toco && !c.reviso; });
          return "<tr>" +
            '<td class="num"><strong>' + esc(hora(p.hecha)) + "</strong></td>" +
            "<td>" + esc(rutaPreop(p.ruta)) + "</td>" +
            '<td><span class="bus-num">' + esc(p.interno || "—") + '</span><span class="menor">' + esc(p.placa) + "</span></td>" +
            "<td>" + chip(e.tono, e.texto) + "</td>" +
            "<td>" + celdaAviso(p) + "</td>" +
            '<td class="num">' + lineasCuentas(p, "llego", false) + "</td>" +
            '<td class="num">' + lineasCuentas(p, "toco", true) +
              (borrados.length ? '<span class="menor">' + esc("Lo quitó sin abrirlo: " + borrados.map(function (c) {
                return (p.cuentas.length > 1 ? c.nombre + " " : "") + hora(c.borro); }).join(", ")) + "</span>" : "") + "</td>" +
            '<td class="num">' + (p.revision ? lineasCuentas(p, "reviso", true) : chip("revisa", "Sin revisar")) + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    html += '<p class="pie">' + (s.cargadoEn ? "Actualizado a las " + fmtHora.format(new Date(s.cargadoEn)) + ". " : "") +
      "Le llegó y Lo tocó los cuenta el celular del despachador, solo si activó los avisos en el Portal de Documentos. " +
      "Revisada = abrió el checklist en el portal (venga o no del aviso). Ningún celular avisa si la persona solo miró el aviso " +
      "sin tocarlo. Quitarlo sin abrirlo solo lo cuentan los Android.</p>";
    cuerpo.innerHTML = html;
  }

  function excelPreop() {
    if (!window.XLSX) return aviso("No cargó la herramienta del Excel. Revise el internet y recargue.", "mal");
    var s = state.preop;
    if (!s.datos || !s.datos.preops.length) return;
    var lista = preopVisibles();
    var filas = lista.map(function (p) {
      var e = ESTADOS_PREOP[p.estado] || { texto: p.estado || "" };
      return { "Día": p.fecha, "Hora": hora(p.hecha), "Ruta": rutaPreop(p.ruta), "Bus": p.interno, "Placa": p.placa, "Estado": e.texto,
        "Aviso a celulares": p.aviso ? p.aviso.enviados || 0 : "", "Le llegó": p.llego ? hora(p.llego) : "", "Lo tocó": p.toco ? hora(p.toco) : "",
        "Revisada": p.revision ? hora(p.revision.en) : "", "Revisada por": p.revision ? p.revision.nombre : "",
        "Minutos para revisar": p.minRevisar != null ? p.minRevisar : "" };
    });
    var porCuenta = [];
    lista.forEach(function (p) {
      p.cuentas.forEach(function (c) {
        porCuenta.push({ "Día": p.fecha, "Hora preoperacional": hora(p.hecha), "Ruta": rutaPreop(p.ruta), "Bus": p.interno, "Despachador": c.nombre,
          "Le llegó": c.llego ? hora(c.llego) : "", "Lo tocó": c.toco ? hora(c.toco) : "", "Lo quitó sin abrirlo": c.borro ? hora(c.borro) : "",
          "Revisó": c.reviso ? hora(c.reviso) : "", "Celular": c.dispositivo || "" });
      });
    });
    var desp = s.datos.despachadores.map(function (x) {
      return { "Despachador": x.nombre, "Rutas": (x.rutas || []).map(rutaPreop).join(", "), "Celulares con avisos": (x.celulares || []).length,
        "Celulares": (x.celulares || []).map(function (c) { return c.dispositivo || "Celular"; }).join(" | ") };
    });
    var libro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(libro, hojaDe(filas.length ? filas : [{ "Preoperacionales": "Ninguna" }], { "Revisada por": 30 }), "Preoperacional");
    XLSX.utils.book_append_sheet(libro, hojaDe(porCuenta.length ? porCuenta : [{ "Marcas": "Ninguna" }], { Despachador: 30 }), "Por despachador");
    XLSX.utils.book_append_sheet(libro, hojaDe(desp.length ? desp : [{ "Despachadores": "Ninguno" }], { Despachador: 30, Celulares: 40 }), "Despachadores");
    XLSX.writeFile(libro, "preoperacional_" + s.fecha + ".xlsx");
  }

  // ================================================================ novedades del conductor (sql v11)
  // El conductor las reporta desde su app: trasbordo, bus varado o daño, accidente o incidente, u otra. Cada una
  // tiene su número y puede traer un video de máximo 1 minuto, que se guarda 90 días. El trasbordo lo reporta el
  // bus que RECIBE los pasajeros y va de una vez a los Ajustes de su movilidad; un despachador lo puede anular aquí.
  // La hoja (conductor_novedades) la ve cualquiera con sesión; el video, solo los despachadores.
  var NOV_TIPOS = { trasbordo: "Trasbordo", varado: "Bus varado o daño", accidente: "Accidente o incidente", otra: "Otra novedad" };
  var CAMPOS_NOVEDAD = "numero,tipo,dia,interno,interno_origen,cantidad,nota,dni_conductor,nombre_conductor,ocurrio_en," +
    "recibido_en,lat,lon,precision_m,video_ruta,video_bytes,video_segundos,video_borrado_en,anulado_por_correo,anulado_en,anulado_motivo," +
    "clave_viaje,viaje";

  // v11.1: cada novedad va pegada a su viaje (la tarjeta del bus las muestra en su renglón)
  function novedadesDelViaje(clave) { return ((state.bus.novPorClave || {})[clave] || []); }

  function textoNovedadCorta(x) {
    return "N° " + x.numero + ": " + (NOV_TIPOS[x.tipo] || x.tipo) +
      (x.tipo === "trasbordo" ? " " + x.cantidad + " del " + x.interno_origen : "") + (x.anulado_en ? " (anulada)" : "");
  }

  function liNovedad(x) {
    return "<li" + (x.anulado_en ? ' class="anulado"' : "") + "><strong>N° " + esc(x.numero) + " · " + esc(NOV_TIPOS[x.tipo] || x.tipo) + "</strong>" +
      (queDeNovedad(x) ? " · " + esc(queDeNovedad(x)) : "") + " · " + hora(x.ocurrio_en) +
      (x.video_ruta && !x.video_borrado_en && state.revisor ? ' <button class="btn btn-chico" type="button" data-nov-video="' + esc(x.numero) + '">▶ Ver video</button>' : "") +
      (!x.anulado_en && state.revisor ? ' <button class="btn btn-chico" type="button" data-nov-anular="' + esc(x.numero) + '">Anular</button>' : "") +
      '<span class="menor">' + esc(capitalizar(x.nombre_conductor || "")) +
        (x.tipo === "trasbordo" && x.nota ? " · " + esc(x.nota) : "") +
        (x.video_ruta ? (x.video_borrado_en ? " · video borrado a los 90 días" : state.revisor ? "" : " · con video") : " · sin video") +
        (x.tipo === "trasbordo" && !x.anulado_en ? " · resta " + x.cantidad + " en la movilidad" : "") + "</span>" +
      (x.anulado_en ? '<span class="menor">Anulada por ' + esc(x.anulado_por_correo || "") + " el " + esc(momento(x.anulado_en)) + ": " + esc(x.anulado_motivo || "") + "</span>" : "") +
      "</li>";
  }
  var CAMPOS_NOVEDAD_MOV = "numero,dia,interno,interno_origen,cantidad,nombre_conductor,ocurrio_en,anulado_en,anulado_motivo,anulado_por_correo";

  function abrirNovedades(desde, hasta) {
    var v = state.nov;
    var cambio = v.desde !== desde || v.hasta !== hasta;
    v.desde = desde;
    v.hasta = hasta;
    $("novDesde").value = desde;
    $("novHasta").value = hasta;
    actualizarPestanas();
    if (cambio || (!v.lista && !v.cargando)) {
      v.lista = null;
      v.error = null;
      pintarNovedades();
      cargarNovedades();
    } else {
      pintarNovedades();
    }
  }

  async function cargarNovedades() {
    var v = state.nov, desde = v.desde, hasta = v.hasta;
    if (!esFecha(desde) || !esFecha(hasta) || desde > hasta) { pintarNovedades(); return; }
    var listo = empezarCarga("Trayendo las novedades…");
    v.cargando = true;
    try {
      var lista = await traerTodo(function () {
        return client.from("conductor_novedades").select(CAMPOS_NOVEDAD).gte("dia", desde).lte("dia", hasta).order("numero", { ascending: false });
      });
      if (v.desde !== desde || v.hasta !== hasta) return;
      v.lista = lista;
      v.hay = true;
      v.error = null;
    } catch (err) {
      if (v.desde !== desde || v.hasta !== hasta) return;
      if (faltaTabla(err)) { v.hay = false; v.lista = []; v.error = null; }
      else v.error = err;
    } finally {
      listo();
      v.cargando = false;
      if (state.vista === "novedades" && v.desde === desde && v.hasta === hasta) pintarNovedades();
    }
    limpiarVideosVencidos();
  }

  function queDeNovedad(x) {
    return x.tipo === "trasbordo" ? x.cantidad + (x.cantidad === 1 ? " pasajero" : " pasajeros") + " del " + x.interno_origen
      : x.nota || "";
  }

  function pintarNovedades() {
    var v = state.nov, cuerpo = $("novCuerpo");
    $("novTipo").value = v.tipo;
    var malo = !esFecha(v.desde) || !esFecha(v.hasta) ? "Escoja las dos fechas." : v.desde > v.hasta ? "La fecha de inicio va antes que la final." : "";
    $("novSub").textContent = malo ? "Las que reportan los conductores desde su app, con su número y su video." :
      (v.desde === v.hasta ? fechaLarga(v.desde) : "Del " + fechaCorta(v.desde) + " al " + fechaCorta(v.hasta)) + " (" + textoCorte() + "). " +
      "El trasbordo lo reporta el bus que recibe los pasajeros y va de una vez a los Ajustes de su movilidad.";
    if (malo) { cuerpo.innerHTML = '<p class="vacio">' + esc(malo) + "</p>"; return; }
    if (!v.hay) { cuerpo.innerHTML = '<p class="caja-error">Falta correr novedades.sql (la versión 11) en Supabase.</p>'; return; }
    if (!v.lista) {
      cuerpo.innerHTML = v.error ? cajaError("No se pudieron traer las novedades: " + textoError(v.error), "recargar-novedades")
        : '<p class="cargando">Trayendo las novedades…</p>';
      return;
    }
    var todas = v.lista;
    var lista = v.tipo ? todas.filter(function (x) { return x.tipo === v.tipo; }) : todas;
    var tras = todas.filter(function (x) { return x.tipo === "trasbordo" && !x.anulado_en; });
    var pasajeros = tras.reduce(function (s, x) { return s + n(x.cantidad); }, 0);
    var anuladas = todas.filter(function (x) { return x.anulado_en; }).length;
    var conVideo = todas.filter(function (x) { return x.video_ruta && !x.video_borrado_en; }).length;
    function caja(titulo, grande, chico, tono) {
      return '<div class="total"' + (tono ? ' data-tono="' + tono + '"' : "") + "><span>" + titulo + "</span><strong>" + grande + "</strong>" +
        (chico ? "<small>" + chico + "</small>" : "") + "</div>";
    }
    var html = '<div class="totales">' +
      caja("Novedades", todas.length, "reportadas por los conductores") +
      caja("Trasbordos", tras.length, miles(pasajeros) + " pasajeros a los Ajustes de la movilidad", tras.length ? "bien" : "") +
      caja("Con video", conVideo, "se guardan 90 días") +
      caja("Anuladas", anuladas, anuladas ? "por un despachador" : "ninguna", anuladas ? "revisa" : "") +
      "</div>";
    if (!state.revisor) html += '<p class="nota">Los videos y el botón para anular solo los tienen los despachadores (tarjeta_revisores).</p>';
    var varios = v.desde !== v.hasta;
    if (!lista.length) {
      html += '<p class="vacio">' + (todas.length ? "Ninguna de ese tipo." : "Ningún conductor reportó novedades en esas fechas.") + "</p>";
    } else {
      html += '<div class="tabla-caja"><table class="tabla-novedades"><thead><tr><th>N°</th><th>' + (varios ? "Cuándo" : "Hora") + "</th><th>Bus</th>" +
        "<th>Qué pasó</th><th>Conductor</th><th>Dónde</th><th>Video</th><th>Estado</th></tr></thead><tbody>" +
        lista.map(function (x) {
          var video = !x.video_ruta ? '<span class="menor">Sin video</span>'
            : x.video_borrado_en ? '<span class="menor">Borrado a los 90 días</span>'
            : state.revisor ? '<button class="btn btn-chico" type="button" data-nov-video="' + esc(x.numero) + '">▶ Ver video</button>' +
              (x.video_segundos ? '<span class="menor">' + esc(String(Math.round(x.video_segundos))) + " s</span>" : "")
            : chip("info", "Con video");
          var estado = x.anulado_en
            ? chip("mal", "Anulada") + '<span class="menor">' + esc(x.anulado_motivo || "") + " · " + esc(x.anulado_por_correo || "") + " · " + esc(momento(x.anulado_en)) + "</span>"
            : (x.tipo === "trasbordo" ? chip("ok", "Resta " + x.cantidad) : chip("", "Registrada")) +
              (state.revisor ? ' <button class="btn btn-chico" type="button" data-nov-anular="' + esc(x.numero) + '">Anular</button>' : "");
          return "<tr" + (x.anulado_en ? ' class="apagado"' : "") + "><td><strong>" + esc(x.numero) + "</strong></td>" +
            '<td class="num">' + (varios ? esc(momento(x.ocurrio_en)) : hora(x.ocurrio_en)) +
              (x.recibido_en && Date.parse(x.recibido_en) - Date.parse(x.ocurrio_en) > 10 * 60000 ? '<span class="menor">llegó ' + esc(momento(x.recibido_en)) + "</span>" : "") + "</td>" +
            '<td><a class="bus-num" href="#/bus/' + encodeURIComponent(x.interno) + "/" + esc(x.dia) + '">' + esc(x.interno) + "</a>" +
              '<span class="menor">' + (x.viaje ? "viaje " + esc(x.viaje) : x.clave_viaje ? "sin despacho" : "sin viaje") + "</span></td>" +
            "<td><strong>" + esc(NOV_TIPOS[x.tipo] || x.tipo) + "</strong>" +
              (queDeNovedad(x) ? '<span class="menor nov-que">' + esc(queDeNovedad(x)) + "</span>" : "") +
              (x.tipo === "trasbordo" && x.nota ? '<span class="menor nov-que">' + esc(x.nota) + "</span>" : "") + "</td>" +
            "<td>" + esc(capitalizar(x.nombre_conductor || "")) + '<span class="menor">' + esc(x.dni_conductor || "") + "</span></td>" +
            "<td>" + lugarDe(x) + "</td><td>" + video + "</td><td>" + estado + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    cuerpo.innerHTML = html;
  }

  function novedadDe(numero) {
    return (state.nov.lista || []).concat(state.bus.novedades || [])
      .filter(function (x) { return String(x.numero) === String(numero); })[0] || null;
  }

  async function verVideoNovedad(numero) {
    var x = novedadDe(numero);
    if (!x || !x.video_ruta) return;
    abrirHoja("Novedad N° " + x.numero + " · " + (NOV_TIPOS[x.tipo] || x.tipo), '<p class="cargando">Trayendo el video…</p>');
    try {
      var res = await conTiempo(client.storage.from("conductor-novedades").createSignedUrl(x.video_ruta, 3600), 20000);
      if (res.error) throw res.error;
      var url = res.data && res.data.signedUrl;
      if ($("hoja").hidden || $("hojaTitulo").textContent.indexOf("N° " + x.numero + " ") < 0) return;
      $("hojaCuerpo").innerHTML = '<video class="video-novedad" controls autoplay playsinline src="' + esc(url) + '"></video>' +
        '<p class="nota"><strong>Bus ' + esc(x.interno) + "</strong> · " + esc(momento(x.ocurrio_en)) + " · " + esc(capitalizar(x.nombre_conductor || "")) +
        (queDeNovedad(x) ? " · " + esc(queDeNovedad(x)) : "") + "</p>" +
        '<p class="nota"><a href="' + esc(url) + '" target="_blank" rel="noopener" download>Descargar el video</a> · el enlace sirve 1 hora. ' +
        "El video se borra solo a los 90 días de subido.</p>";
    } catch (err) {
      $("hojaCuerpo").innerHTML = cajaError("No se pudo traer el video: " + textoError(err));
    }
  }

  function abrirAnularNovedad(numero) {
    var x = novedadDe(numero);
    if (!x) return;
    abrirHoja("Anular la novedad N° " + x.numero,
      "<p><strong>" + esc(NOV_TIPOS[x.tipo] || x.tipo) + "</strong> en el " + esc(x.interno) + " · " + esc(momento(x.ocurrio_en)) +
        (queDeNovedad(x) ? " · " + esc(queDeNovedad(x)) : "") + "</p>" +
      '<p class="nota">La novedad no se borra: queda anulada, con quién, cuándo y por qué.' +
        (x.tipo === "trasbordo" ? " Sus " + x.cantidad + " pasajeros dejan de restarse en la movilidad del " + esc(x.interno) + "." : "") + "</p>" +
      '<form id="formAnularNovedad" novalidate><label class="campo"><span>Por qué</span><textarea id="anularNovMotivo" maxlength="300"></textarea></label>' +
      '<p id="anularNovError" class="error" hidden></p>' +
      '<div class="acciones"><button class="btn btn-peligro" type="submit" id="anularNovGuardar">Anular</button>' +
      '<button class="btn" type="button" data-cerrar-hoja>Cancelar</button></div></form>',
      function (caja) {
        caja.querySelector("#formAnularNovedad").addEventListener("submit", async function (ev) {
          ev.preventDefault();
          var motivo = $("anularNovMotivo").value.trim();
          if (!motivo) {
            $("anularNovError").textContent = "Escriba por qué.";
            $("anularNovError").hidden = false;
            return;
          }
          $("anularNovGuardar").disabled = true;
          try {
            var res = await conTiempo(client.rpc("conductor_novedad_anular", { p_numero: x.numero, p_motivo: motivo }));
            if (res.error) throw res.error;
            cerrarHoja();
            aviso("Novedad N° " + x.numero + " anulada.");
            state.mov.filas = null;              // la movilidad se vuelve a traer al abrirla
            if (state.vista === "bus") cargarBus(); else cargarNovedades();
          } catch (err) {
            $("anularNovError").textContent = textoError(err);
            $("anularNovError").hidden = false;
            $("anularNovGuardar").disabled = false;
          }
        });
      });
  }

  // A los 90 días el video se borra: lo hace Control cuando entra un despachador (una vez por sesión).
  async function limpiarVideosVencidos() {
    if (!state.revisor || state.nov.limpiado) return;
    state.nov.limpiado = true;
    try {
      var res = await conTiempo(client.rpc("conductor_novedades_videos_vencidos"), 20000);
      if (res.error) return;
      for (var i = 0; i < (res.data || []).length; i++) {
        var x = res.data[i];
        var b = await conTiempo(client.storage.from("conductor-novedades").remove([x.video_ruta]), 20000);
        if (b.error) continue;
        await conTiempo(client.rpc("conductor_novedad_video_borrado", { p_numero: x.numero }), 20000);
      }
    } catch (_) { /* se intenta la próxima vez */ }
  }

  // ================================================================ ALARMAS (v0.23.0): GPS muerto y bus sin despacho
  // Pedido del usuario (25-nov-2026): "cuando muera un GPS también se debe tener una alarma, eso es super importante",
  // y lo mismo para los viajes que salen sin despacho. Un letrero rojo arriba, en todas las pestañas, que se revisa solo
  // cada minuto. Solo lee lo que ya publica el programa de la fila (enturne_flota), la programación y la tarjeta.
  // - GPS MUERTO: el bus debería estar trabajando y su GPS se calló. Medido el 25-nov: andando reportan cada 1 a 5 min y
  //   parqueados hasta cada 15. Despachado: 12 min o más; en la fila o en su turno sin despacho: 25 min o más. Fuera de
  //   turno y sin despacho (guardado) no avisa. Si se calla más de la mitad de la flota a la vez, un solo aviso.
  // - VA SIN DESPACHO: bus sin despacho, con GPS al día, a más de 5 km de los puntos de Medellín y a más de 3 km del
  //   aeropuerto, o sea por la carretera. Así no avisa los movimientos dentro de Medellín (de Almacentro a Nutibara) ni
  //   el despacho que se pone un minuto tarde: el aviso del programa de la fila dio 64 el 25-nov y solo 20 eran reales.
  // - LLEGÓ SIN DESPACHO: el viaje sin despacho que la tarjeta ya confirmó, durante 40 min después de llegar.
  var ALARMA = {
    CADA_MS: 60 * 1000, TURNOS_CADA_MS: 10 * 60 * 1000, GPS_ANDANDO_MIN: 12, GPS_QUIETO_MIN: 25, GPS_AL_DIA_MIN: 5,
    LEJOS_MEDELLIN_M: 5000, LEJOS_AEROPUERTO_M: 3000, LLEGO_MIN: 40, SILENCIO_MIN: 30, SERVIDOR_QUIETO_MIN: 5,
    ERROR_MIN: 3, TURNO_HOLGURA_MIN: 30,
  };
  var CENTROS_MEDELLIN = [["Almacentro", 6.2364, -75.57095], ["CC San Diego", 6.23692, -75.57], ["Nutibara", 6.2529, -75.56683],
    ["Terminal Norte", 6.27981, -75.57143]];
  var CENTRO_AEROPUERTO = [6.17121, -75.43148];     // Patio Azul
  var NOMBRE_IT = { 4500: "Terminalnorte-autopista-aeropuerto", 4501: "Aeropuerto-autopista-terminalnorte",
    4502: "Nutibara-exposiciones-tunel-aeropuerto", 4503: "Aeropuerto-Tunel-Exposiciones-Nutibara",
    4504: "ccsandiego-tunel-aeropuerto", 4505: "Almacentro-Tunel-Aeropuerto", 4507: "Aeropuerto - Tunel - ccsandiego" };
  var TITULO_BASE = document.title;
  var LLAVE_SILENCIO = "control-alarmas-silencio";

  function metrosEntre(a1, o1, a2, o2) {
    var rad = Math.PI / 180, x = (o2 - o1) * rad * Math.cos((a1 + a2) / 2 * rad), y = (a2 - a1) * rad;
    return 6371000 * Math.sqrt(x * x + y * y);
  }
  function kmAlarma(m) { return (Math.round(m / 100) / 10).toFixed(1).replace(".", ","); }
  function leerSilencio() {
    try { return JSON.parse(localStorage.getItem(LLAVE_SILENCIO) || "{}") || {}; } catch (_) { return {}; }
  }
  function guardarSilencio(s) {
    try { localStorage.setItem(LLAVE_SILENCIO, JSON.stringify(s)); } catch (_) { /* sin almacenamiento: dura esta vista */ }
    state.alarmas.silencio = s;
  }

  // La programación de ayer y hoy, por bus: [[entrada, salida], ...] en milisegundos. Se pide cada 10 min.
  async function cargarTurnosAlarma() {
    var a = state.alarmas;
    if (a.turnos && Date.now() - a.turnosEn < ALARMA.TURNOS_CADA_MS) return;
    var hoy = fechaDe(Date.now());
    var r = await conTiempo(client.from("programacion_turnos").select("vehiculo,entrada_ts,salida_ts")
      .in("fecha", [sumarDias(hoy, -1), hoy]).not("entrada_ts", "is", null).not("salida_ts", "is", null).limit(5000));
    if (r.error) throw r.error;
    var t = {};
    (r.data || []).forEach(function (p) {
      var k = String(p.vehiculo || "").trim().replace(/^0+/, "");
      var ini = Date.parse(p.entrada_ts), fin = Date.parse(p.salida_ts);
      if (k && ini && fin) (t[k] = t[k] || []).push([ini, fin]);
    });
    a.turnos = t;
    a.turnosEn = Date.now();
  }

  function enTurnoAlarma(bus, ahora) {
    var m = ALARMA.TURNO_HOLGURA_MIN * 60000;
    return ((state.alarmas.turnos || {})[bus] || []).some(function (x) { return x[0] - m <= ahora && ahora <= x[1] + m; });
  }

  async function cargarAlarmas() {
    var a = state.alarmas;
    if (a.cargando || !state.user) return;
    a.cargando = true;
    try {
      var hoy = diaDeHoy();
      var r = await Promise.all([
        conTiempo(client.from("enturne_flota").select("mid,interno,estado,itinerario_id,gps_en,lat,lon,actualizado_en").limit(500)),
        conTiempo(client.from("tarjeta_viajes").select("interno,punto_salida,punto_llegada,arranco_en,despacho_en,llego_en,pasajeros")
          .gte("dia", sumarDias(hoy, -1)).eq("sin_despacho", true).is("repetido_de", null)
          .gte("llego_en", new Date(Date.now() - ALARMA.LLEGO_MIN * 60000).toISOString()).limit(200)),
        cargarTurnosAlarma().then(function () { return null; }, function (e) { return e || true; }),
      ]);
      if (r[0].error) throw r[0].error;
      a.flota = r[0].data || [];
      a.llegados = r[1].error ? [] : r[1].data || [];
      a.sinTurnos = !!r[2] && !a.turnos;
      a.error = null;
      a.bienEn = Date.now();
    } catch (err) {
      a.error = err;
    } finally {
      a.cargando = false;
      armarAlarmas(Date.now());
      pintarAlarmas();
    }
  }

  function nombreItAlarma(v) { return NOMBRE_IT[String(v)] || String(v || ""); }

  // ¿La última posición está en un punto? (500 m de los de Medellín; 2 km de Patio Azul, que alcanza el aeropuerto)
  // El 25-nov el 753 (Almacentro) y el 745 (Nutibara) despachados y parqueados dieron falsa alarma a los 12 min.
  function enUnPuntoAlarma(b) {
    if (b.lat == null || b.lon == null) return false;
    if (CENTROS_MEDELLIN.some(function (c) { return metrosEntre(+b.lat, +b.lon, c[1], c[2]) <= 500; })) return true;
    return metrosEntre(+b.lat, +b.lon, CENTRO_AEROPUERTO[0], CENTRO_AEROPUERTO[1]) <= 2000;
  }

  // Las alarmas de este momento: [{clave, tipo, bus, titulo, texto}]
  function armarAlarmas(ahora) {
    var a = state.alarmas, lista = [];
    if (a.error) {
      if (ahora - (a.bienEn || a.desde || ahora) >= ALARMA.ERROR_MIN * 60000)
        lista.push({ clave: "sin-revisar", tipo: "error", bus: "", titulo: "Alarmas sin revisar",
          texto: "No se pudieron revisar las alarmas de GPS y despachos " + haceTexto(ahora - (a.bienEn || a.desde || ahora)) +
            ". Revise la conexión a internet." });
      a.lista = lista;
      return;
    }
    var por = flotaPorBus(a.flota), buses = Object.keys(por);
    var ultima = 0;
    (a.flota || []).forEach(function (b) { ultima = Math.max(ultima, Date.parse(b.actualizado_en) || 0); });
    if (!ultima || ahora - ultima > ALARMA.SERVIDOR_QUIETO_MIN * 60000) {
      lista.push({ clave: "servidor", tipo: "servidor", bus: "", titulo: "Fila sin publicar",
        texto: "El programa de la fila no publica " + (ultima ? haceTexto(ahora - ultima) : "nada") +
          ": no se pueden revisar los GPS ni la fila." });
    } else {
      var frescos = buses.filter(function (k) { return ahora - (Date.parse(por[k].gps_en) || 0) <= 10 * 60000; }).length;
      if (buses.length && frescos < buses.length / 2) {
        lista.push({ clave: "gps-todos", tipo: "gps", bus: "", titulo: "GPS de la flota",
          texto: "Solo " + frescos + " de " + buses.length + " buses reportan GPS en los últimos 10 min: ¿se cayó Sonar o la señal?" });
      } else {
        buses.sort(function (x, y) { return Number(x) - Number(y); }).forEach(function (k) {
          var b = por[k], gpsMs = Date.parse(b.gps_en) || 0, min = gpsMs ? (ahora - gpsMs) / 60000 : null;
          // Despachado pero todavía parqueado en un punto (esperando salir) reporta como parqueado: cada 10-15 min.
          var parqueado = enUnPuntoAlarma(b), andando = b.estado === "despachado" && !parqueado;
          var enFila = b.estado === "en_fila", turno = enTurnoAlarma(k, ahora);
          if ((andando && (min == null || min >= ALARMA.GPS_ANDANDO_MIN)) ||
              (!andando && (enFila || turno || b.estado === "despachado") && (min == null || min >= ALARMA.GPS_QUIETO_MIN))) {
            lista.push({ clave: "gps-" + k, tipo: "gps", bus: k, titulo: "GPS muerto",
              texto: "El " + k + (andando ? " va despachado" + (b.itinerario_id ? " (" + nombreItAlarma(b.itinerario_id) + ")" : "")
                : enFila ? " está en la fila" : b.estado === "despachado" ? " está despachado" +
                  (b.itinerario_id ? " (" + nombreItAlarma(b.itinerario_id) + ")" : "") + " pero sigue en el punto"
                : " está en su turno sin despacho") +
                " y su GPS no reporta " + (gpsMs ? haceTexto(ahora - gpsMs) + " (el último a las " + hora(b.gps_en) + ")" : "nunca") + "." });
            return;
          }
          if (b.estado !== "despachado" && !enFila && min != null && min <= ALARMA.GPS_AL_DIA_MIN && b.lat != null && b.lon != null) {
            var dMed = Math.min.apply(null, CENTROS_MEDELLIN.map(function (c) { return metrosEntre(+b.lat, +b.lon, c[1], c[2]); }));
            var dAer = metrosEntre(+b.lat, +b.lon, CENTRO_AEROPUERTO[0], CENTRO_AEROPUERTO[1]);
            if (dMed > ALARMA.LEJOS_MEDELLIN_M && dAer > ALARMA.LEJOS_AEROPUERTO_M)
              lista.push({ clave: "via-" + k, tipo: "via", bus: k, titulo: "Va sin despacho",
                texto: "El " + k + " va por la carretera SIN DESPACHO: a " + kmAlarma(dMed) + " km de Medellín y a " +
                  kmAlarma(dAer) + " km del aeropuerto (GPS de las " + hora(b.gps_en) + ")." });
          }
        });
      }
    }
    (a.llegados || []).forEach(function (v) {
      var k = String(v.interno || "").trim().replace(/^0+/, ""), sale = v.arranco_en || v.despacho_en;
      lista.push({ clave: "llego-" + k + "-" + (sale || v.llego_en), tipo: "llego", bus: k, titulo: "Llegó sin despacho",
        texto: "El " + k + " salió de " + (v.punto_salida || "un sitio fuera de los puntos") + (sale ? " a las " + hora(sale) : "") +
          " y llegó a " + (v.punto_llegada || "otro sitio") + " a las " + hora(v.llego_en) + " sin despacho, con " +
          (v.pasajeros == null ? "?" : v.pasajeros) + " pasajeros." });
    });
    a.lista = lista;
  }

  var ORDEN_ALARMA = { error: 0, servidor: 1, gps: 2, via: 3, llego: 4 };

  function pintarAlarmas() {
    var a = state.alarmas, caja = $("alarmas");
    if (!caja) return;
    var ahora = Date.now(), sil = leerSilencio(), cambio = false;
    Object.keys(sil).forEach(function (k) { if (!(sil[k] > ahora)) { delete sil[k]; cambio = true; } });
    if (cambio) guardarSilencio(sil);
    var todas = (a.lista || []).slice().sort(function (x, y) { return ORDEN_ALARMA[x.tipo] - ORDEN_ALARMA[y.tipo]; });
    var vivas = todas.filter(function (x) { return !(sil[x.clave] > ahora); });
    var vistas = todas.length - vivas.length;
    document.title = (vivas.length ? "(" + vivas.length + ") " : "") + TITULO_BASE;
    if (!state.user || !vivas.length) {
      caja.hidden = true;
      caja.innerHTML = "";
      return;
    }
    // "GPS muerto: 790, 791 · Va sin despacho: 733"
    var grupos = [], porTitulo = {};
    vivas.forEach(function (x) {
      if (!porTitulo[x.titulo]) { porTitulo[x.titulo] = []; grupos.push(x.titulo); }
      if (x.bus) porTitulo[x.titulo].push(x.bus);
    });
    var resumen = grupos.map(function (g) { return g + (porTitulo[g].length ? ": " + porTitulo[g].join(", ") : ""); }).join(" · ");
    caja.hidden = false;
    caja.setAttribute("data-tono", vivas.some(function (x) { return x.tipo === "gps" || x.tipo === "via"; }) ? "alarma" : "aviso");
    caja.innerHTML = '<div class="alarmas-barra">' +
        '<span class="alarmas-icono" aria-hidden="true">!</span>' +
        '<b class="alarmas-cuenta">' + vivas.length + (vivas.length === 1 ? " alarma" : " alarmas") + "</b>" +
        '<span class="alarmas-resumen">' + esc(resumen) + "</span>" +
        '<button type="button" class="btn btn-chico alarmas-ver" data-alarma-ver aria-expanded="' + !!a.abierta + '">' +
          (a.abierta ? "Ocultar" : "Ver") + "</button>" +
      "</div>" +
      (a.abierta ? '<ul class="alarmas-lista">' + vivas.map(function (x) {
          return '<li data-tipo="' + x.tipo + '"><div class="alarmas-texto"><b>' + esc(x.titulo) + "</b> " + esc(x.texto) + "</div>" +
            '<div class="alarmas-acciones">' +
              (x.bus ? '<a class="btn btn-sutil btn-chico" href="#/bus/' + encodeURIComponent(x.bus) + "/" + diaDeHoy() + '">Tarjeta del bus</a>' : "") +
              '<button type="button" class="btn btn-sutil btn-chico" data-alarma-vista="' + esc(x.clave) + '">Ya la vi (' +
                ALARMA.SILENCIO_MIN + " min)</button>" +
            "</div></li>";
        }).join("") + "</ul>" +
        '<p class="alarmas-pie">Se revisa sola cada minuto.' +
          (vistas ? " " + vistas + (vistas === 1 ? " alarma escondida" : " alarmas escondidas") + " por " + ALARMA.SILENCIO_MIN + " min." : "") +
          (a.sinTurnos ? " Sin la programación: los buses parqueados no se revisan." : "") +
          ' Un bus con el GPS dañado se mete a la fila desde la pestaña <a href="#/fila">Fila</a>.</p>' : "");
  }

  function clicAlarmas(t) {
    var el;
    if (t.closest("[data-alarma-ver]")) {
      state.alarmas.abierta = !state.alarmas.abierta;
      pintarAlarmas();
      return true;
    }
    if ((el = t.closest("[data-alarma-vista]"))) {
      var s = leerSilencio();
      s[el.getAttribute("data-alarma-vista")] = Date.now() + ALARMA.SILENCIO_MIN * 60000;
      guardarSilencio(s);
      pintarAlarmas();
      return true;
    }
    return false;
  }

  // ================================================================ FILA (sql v20): quién espera turno, y meter a mano
  // La fila que publica el programa de la fila (enturne_filas), la misma de la app del aeropuerto y el portal del
  // conductor. El bus con el GPS dañado no lo ve llegar nadie y nunca entra: un despachador lo mete a mano
  // (fila_meter_a_mano). Control no escribe la fila: el pedido queda en fila_a_mano y el vigilante de la fila lo pasa
  // en menos de un minuto, en el turno de su hora de llegada. Lo saca solo cuando le dan despacho, o con Sacar.
  var PUNTOS_FILA = ["Aeropuerto", "Almacentro", "Nutibara", "Terminal Norte"];
  var MOTIVOS_A_MANO = { gps_danado: "GPS dañado o apagado", no_lo_metio: "Tiene GPS pero el sistema no lo metió", otro: "Otro" };
  var CAMPOS_FILA = "mid,interno,punto,pos,llego_en,espera_min,llegada_tipo,itinerario_id,itinerario,actualizado_en";
  // En el AEROPUERTO la fila va por itinerario: la app del aeropuerto y el portal del conductor hacen un grupo por el
  // itinerario con que subió cada bus, cada uno con su numeración ("4 de 6"). Aquí se ve igual, y al meter un bus allá
  // se escoge con cuál subió, para que quede en su grupo y no en "Sin itinerario". Los de subida, con el nombre de Sonar.
  var SUBIDAS_AEROPUERTO = [["4505", "Almacentro-Tunel-Aeropuerto"], ["4504", "ccsandiego-tunel-aeropuerto"],
    ["4502", "Nutibara-exposiciones-tunel-aeropuerto"], ["4500", "Terminalnorte-autopista-aeropuerto"],
    ["3395", "San Diego-Aeropuerto-Variante Palmas"], ["3387", "Nutibara-Aeropuerto-Autopista"],
    ["3394", "Nutibara-Aeropuerto-Variante Palmas"]];
  var SIN_ITINERARIO = "Sin itinerario";
  var PUNTO_POR_ITINERARIO = "Aeropuerto";
  var FILA_VIEJA_MS = 3 * 60 * 1000;         // la fila sin publicar esto: el programa de la fila no está trabajando
  var A_MANO_LENTO_MS = 3 * 60 * 1000;       // un pedido sin entrar esto: el vigilante no lo ha recogido

  function normalizarIt(v) { return String(v == null ? "" : v).toLowerCase().replace(/\s+/g, ""); }

  // El nombre con que se ve un itinerario: el que trae la fila del servidor para ese código o, si no, el de Sonar.
  function nombreSubida(id) {
    id = String(id || "");
    var f = (state.fila.filas || []).filter(function (r) { return String(r.itinerario_id || "") === id && r.itinerario; })[0];
    if (f) return f.itinerario;
    var c = SUBIDAS_AEROPUERTO.filter(function (x) { return x[0] === id; })[0];
    return c ? c[1] : "";
  }

  // El código de subida al aeropuerto que trae el bus en Sonar (código o nombre), o "".
  function subidaDelBus(b) {
    var v = b && b.itinerario_id;
    if (!v) return "";
    var c = SUBIDAS_AEROPUERTO.filter(function (x) { return x[0] === String(v) || normalizarIt(x[1]) === normalizarIt(v); })[0];
    return c ? c[0] : "";
  }

  function haceTexto(ms) {
    var min = Math.max(0, Math.round(ms / 60000));
    if (min < 1) return "hace menos de 1 min";
    if (min < 60) return "hace " + min + " min";
    var h = Math.floor(min / 60), m = min % 60;
    return "hace " + h + " h" + (m ? " " + m + " min" : "");
  }

  // "14:20" de hoy (hora de Colombia) -> ISO. Si queda más tarde que ahora es de anoche (las 23:50 a las 00:10).
  function horaDeHoyAIso(hhmm) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
    if (!m || +m[1] > 23 || +m[2] > 59) return null;
    var t = Date.parse(fechaDe(Date.now()) + "T" + (m[1].length < 2 ? "0" : "") + m[1] + ":" + m[2] + ":00-05:00");
    if (t > Date.now() + 2 * 60000) t -= 24 * HORA_MS;
    return new Date(t).toISOString();
  }

  function abrirFila() {
    var f = state.fila;
    pintarFila();
    if (!f.cargando && (!f.filas || Date.now() - (f.cargadoEn || 0) > 20000)) cargarFila(!!f.filas);
  }

  async function cargarFila(silencioso) {
    var f = state.fila;
    if (f.cargando) return;
    f.cargando = true;
    var listo = silencioso ? sinCarga : empezarCarga("Trayendo la fila…");
    try {
      var hoy = diaDeHoy();
      var r = await Promise.all([
        conTiempo(client.from("enturne_filas").select(CAMPOS_FILA).limit(500)),
        conTiempo(client.from("enturne_flota").select("mid,interno,estado,itinerario_id,gps_en,actualizado_en").limit(500)),
        conTiempo(client.from("fila_a_mano").select("*").or("dia.eq." + hoy + ",estado.in.(pedido,en_fila)").order("pedido_en", { ascending: false }).limit(300)),
        conTiempo(client.from("fila_vigilante").select("id,en,que,interno,punto,motivo").eq("dia", hoy).order("en", { ascending: false }).limit(300)),
      ]);
      if (r[0].error) throw r[0].error;
      if (r[1].error) throw r[1].error;
      f.filas = r[0].data || [];
      f.flota = r[1].data || [];
      f.hayAMano = !(r[2].error && faltaTabla(r[2].error));
      if (r[2].error && f.hayAMano) throw r[2].error;
      f.aMano = r[2].error ? [] : r[2].data || [];
      f.hayDiario = !(r[3].error && faltaTabla(r[3].error));
      f.diario = r[3].error ? [] : r[3].data || [];
      f.error = null;
      f.cargadoEn = Date.now();
    } catch (err) {
      f.error = err;
    } finally {
      listo();
      f.cargando = false;
      if (state.vista === "fila") pintarFila();
    }
  }

  // Un renglón por bus (si a un bus le cambiaron el GPS sale dos veces: se queda el del GPS más nuevo).
  function flotaPorBus(flota) {
    var por = {};
    (flota || []).forEach(function (b) {
      var k = String(b.interno || "").replace(/^0+/, "");
      if (k && (!por[k] || Date.parse(b.gps_en || 0) > Date.parse(por[k].gps_en || 0))) por[k] = b;
    });
    return por;
  }

  function comoEntro(r) {
    if (r.llegada_tipo === "a_mano") return chip("info", "A mano");
    if (r.llegada_tipo === "vigilante") {
      return r.itinerario_id ? chip("revisa", "Vigilante") + '<span class="menor">despacho al revés o sin cerrar</span>'
        : chip("revisa", "Parqueado") + '<span class="menor">sin despacho</span>';
    }
    return '<span class="menor">Con despacho</span>';
  }

  // Los renglones de un punto: en el aeropuerto, un grupo por itinerario (por nombre, los sin itinerario al final),
  // cada uno numerado desde 1, como la app del aeropuerto; en los demás, una sola lista.
  function renglonesFila(p, lista) {
    var fila = function (r, i) {
      return "<tr" + (r.llegada_tipo === "a_mano" ? ' class="fila-a-mano"' : "") + '><td class="n"><strong>' + (i + 1) + "</strong></td>" +
        '<td><span class="bus-num">' + esc(r.interno) + "</span></td>" +
        "<td>" + esc(hora(r.llego_en)) + "</td>" +
        '<td class="n">' + (r.llego_en ? esc(String(Math.max(0, Math.round((Date.now() - Date.parse(r.llego_en)) / 60000)))) + " min" : "—") + "</td>" +
        "<td>" + comoEntro(r) + "</td></tr>";
    };
    if (p !== PUNTO_POR_ITINERARIO) return lista.map(fila).join("");
    var grupos = {};
    lista.forEach(function (r) {
      var k = r.itinerario || (r.itinerario_id && nombreSubida(r.itinerario_id)) || SIN_ITINERARIO;
      (grupos[k] || (grupos[k] = [])).push(r);
    });
    return Object.keys(grupos).sort(function (a, b) {
      return (a === SIN_ITINERARIO) - (b === SIN_ITINERARIO) || a.localeCompare(b, "es");
    }).map(function (k) {
      return '<tr class="fila-grupo"><th colspan="5">' + esc(k) + ' <span class="fila-cuenta">' + grupos[k].length +
        (grupos[k].length === 1 ? " bus" : " buses") + "</span></th></tr>" + grupos[k].map(fila).join("");
    }).join("");
  }

  function pintarFila() {
    var f = state.fila, cuerpo = $("filaCuerpo");
    pintarMeterFila();
    if (!f.filas) {
      cuerpo.innerHTML = f.error ? cajaError("No se pudo traer la fila: " + textoError(f.error), "recargar-fila")
        : '<p class="cargando">Trayendo la fila…</p>';
      return;
    }
    var html = "";
    if (f.error) html += cajaError("No se pudo actualizar la fila: " + textoError(f.error), "recargar-fila");
    var foto = Math.max.apply(null, f.flota.map(function (b) { return Date.parse(b.actualizado_en) || 0; }).concat([0]));
    var vieja = !foto || Date.now() - foto > FILA_VIEJA_MS;
    $("filaSub").textContent = "Quién está esperando turno en cada punto, como lo ven la app del aeropuerto y el portal del conductor." +
      (foto ? " Publicada a las " + hora(new Date(foto).toISOString()) + "." : "");
    if (vieja) {
      html += '<p class="caja-error">El programa de la fila no publica desde ' + (foto ? "las " + esc(hora(new Date(foto).toISOString())) : "hace rato") +
        ": la lista puede estar vieja, y lo que se meta a mano entra cuando vuelva a publicar.</p>";
    }
    // --- la fila de cada punto
    var porPunto = {};
    f.filas.forEach(function (r) { (porPunto[r.punto] || (porPunto[r.punto] = [])).push(r); });
    var puntos = PUNTOS_FILA.concat(Object.keys(porPunto).filter(function (p) { return PUNTOS_FILA.indexOf(p) < 0; }).sort());
    html += '<div class="fila-puntos">' + puntos.map(function (p) {
      var lista = (porPunto[p] || []).slice().sort(function (a, b) {
        return (a.pos == null) - (b.pos == null) || (a.pos || 0) - (b.pos || 0) ||
          (!a.itinerario_id) - (!b.itinerario_id) || (Date.parse(a.llego_en) || 0) - (Date.parse(b.llego_en) || 0);
      });
      return '<section class="fila-punto' + (p === PUNTO_POR_ITINERARIO ? " fila-punto-it" : "") + '"><h2>' + esc(p) + ' <span class="fila-cuenta">' + lista.length + (lista.length === 1 ? " bus" : " buses") + "</span></h2>" +
        (p === PUNTO_POR_ITINERARIO && lista.length ? '<p class="nota fila-por-it">Por itinerario, como en la app del aeropuerto: el turno es dentro de cada uno.</p>' : "") +
        (!lista.length ? '<p class="vacio">Nadie esperando.</p>' :
          '<table><thead><tr><th class="n">Turno</th><th>Bus</th><th>Llegó</th><th class="n">Espera</th><th>Cómo</th></tr></thead><tbody>' +
          renglonesFila(p, lista) + "</tbody></table>") + "</section>";
    }).join("") + "</div>";

    // --- los metidos a mano hoy
    html += '<h2 class="fila-titulo">Metidos a mano hoy</h2>';
    if (!f.hayAMano) {
      html += '<p class="caja-error">Falta correr fila_vigilante.sql (la versión 20) en Supabase.</p>';
    } else if (!f.aMano.length) {
      html += '<p class="vacio">Nadie metido a mano hoy.</p>';
    } else {
      var enFila = {};
      f.filas.forEach(function (r) { enFila[String(r.mid)] = r; });
      html += '<div class="tabla-caja"><table class="tabla-a-mano"><thead><tr><th>Hora</th><th>Bus</th><th>Punto</th><th>Llegó</th>' +
        "<th>Por qué</th><th>Quién</th><th>Estado</th></tr></thead><tbody>" +
        f.aMano.map(function (x) {
          var estado;
          if (x.estado === "pedido") {
            estado = chip("revisa", "Esperando que entre") +
              (Date.now() - Date.parse(x.pedido_en) > A_MANO_LENTO_MS
                ? '<span class="menor fila-lento">Todavía no entra: el vigilante de la fila no lo ha recogido. Avise a sistemas.</span>'
                : '<span class="menor">entra en menos de un minuto</span>');
          } else if (x.estado === "en_fila") {
            var r = enFila[String(x.mid)];
            estado = chip("ok", "En la fila") + '<span class="menor">' + (r ? esc(r.punto) + " · entró a las " + esc(hora(x.entro_en)) : "entró a las " + esc(hora(x.entro_en))) + "</span>" +
              (x.sacar_pedido_en ? '<span class="menor fila-lento">Saliendo: lo sacó ' + esc(x.sacar_pedido_por || "") + "</span>" : "");
          } else {
            estado = chip("", "Salió") + '<span class="menor">' + esc(hora(x.salio_en)) + " · " + esc(x.salida || "") + "</span>";
          }
          var sacar = state.revisor && x.estado !== "fuera" && !x.sacar_pedido_en
            ? ' <button class="btn btn-chico" type="button" data-fila-sacar="' + esc(x.id) + '">Sacar</button>' : "";
          return "<tr" + (x.estado === "fuera" ? ' class="apagado"' : "") + "><td>" + esc(hora(x.pedido_en)) + "</td>" +
            '<td><span class="bus-num">' + esc(x.interno) + "</span></td><td>" + esc(x.punto) +
            (x.itinerario_id ? '<span class="menor">' + esc(nombreSubida(x.itinerario_id) || x.itinerario_id) + "</span>" : "") +
            "</td><td>" + esc(hora(x.llego_en)) + "</td>" +
            "<td>" + esc(MOTIVOS_A_MANO[x.motivo] || x.motivo) + (x.nota ? '<span class="menor">' + esc(x.nota) + "</span>" : "") + "</td>" +
            '<td><span class="menor">' + esc(x.pedido_por || "") + "</span></td>" +
            "<td>" + estado + sacar + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }

    // --- lo que hizo el vigilante hoy
    if (f.hayDiario && f.diario.length) {
      var QUE = { metio: ["ok", "Metió"], saco: ["", "Sacó"], aviso: ["revisa", "Aviso"] };
      html += '<details class="fila-diario"><summary>Lo que hizo el vigilante de la fila hoy (' + f.diario.length + ")</summary>" +
        '<div class="tabla-caja"><table><thead><tr><th>Hora</th><th></th><th>Bus</th><th>Punto</th><th>Qué pasó</th></tr></thead><tbody>' +
        f.diario.map(function (d) {
          var q = QUE[d.que] || ["", d.que];
          return "<tr><td>" + esc(hora(d.en)) + "</td><td>" + chip(q[0], q[1]) + "</td><td>" + esc(d.interno || "—") + "</td>" +
            "<td>" + esc(d.punto || "—") + '</td><td class="fila-motivo">' + esc(d.motivo || "") + "</td></tr>";
        }).join("") + "</tbody></table></div></details>";
    }
    cuerpo.innerHTML = html;
  }

  // El formulario para meter un bus (solo los despachadores). No se vuelve a pintar mientras alguien escribe en él.
  function pintarMeterFila() {
    var f = state.fila, caja = $("filaMeter");
    if (!state.revisor) {
      caja.innerHTML = '<p class="nota">Meter un bus a la fila a mano (cuando se le daña el GPS) solo lo pueden hacer los despachadores (tarjeta_revisores).</p>';
      return;
    }
    if (!f.filas || !f.hayAMano) { caja.innerHTML = ""; return; }
    var form = $("filaFormMeter");
    if (form && form.contains(document.activeElement)) { pistaBusFila(); return; }
    var antes = form ? { bus: form.bus.value, punto: form.punto.value, hora: form.hora.value, motivo: form.motivo.value, nota: form.nota.value,
      it: form.it.value, horaSola: form.hora.getAttribute("data-sola") === "1", itSolo: form.it.getAttribute("data-sola") === "1" } : null;
    var porBus = flotaPorBus(f.flota);
    var ocupado = {};
    f.filas.forEach(function (r) { ocupado[String(r.interno).replace(/^0+/, "")] = "ya está en la fila de " + r.punto; });
    f.aMano.forEach(function (x) { if (x.estado !== "fuera") ocupado[x.interno] = "ya lo metieron a mano"; });
    var buses = Object.keys(porBus).sort(compararInternos);
    caja.innerHTML = '<form id="filaFormMeter" class="fila-meter" data-form="fila-meter" novalidate>' +
      "<div><h2>Meter un bus a la fila a mano</h2>" +
      '<p class="nota">Para el bus con el GPS dañado: el sistema no lo ve llegar y no lo mete solo. Entra en menos de un minuto, en el turno de la hora en que llegó, y sale solo cuando le den despacho.</p></div>' +
      '<div class="fila-meter-campos">' +
      '<label class="campo"><span>Bus</span><select name="bus" required><option value="">Escoja…</option>' +
      buses.map(function (k) {
        return '<option value="' + esc(k) + '"' + (ocupado[k] ? " disabled" : "") + ">" + esc(k + (ocupado[k] ? " · " + ocupado[k] : "")) + "</option>";
      }).join("") + "</select></label>" +
      '<label class="campo"><span>Punto</span><select name="punto" required><option value="">Escoja…</option>' +
      PUNTOS_FILA.map(function (p) { return '<option value="' + esc(p) + '">' + esc(p) + "</option>"; }).join("") + "</select></label>" +
      '<label class="campo" id="filaCampoIt" hidden><span>Subió por</span><select name="it"><option value="">Escoja el itinerario…</option>' +
      SUBIDAS_AEROPUERTO.map(function (x) { return '<option value="' + esc(x[0]) + '">↑ ' + esc(nombreSubida(x[0]) + " (" + x[0] + ")") + "</option>"; }).join("") +
      "</select></label>" +
      '<label class="campo"><span>Llegó a las</span><input name="hora" type="time" required></label>' +
      '<label class="campo"><span>Por qué</span><select name="motivo">' +
      Object.keys(MOTIVOS_A_MANO).map(function (k) { return '<option value="' + k + '">' + esc(MOTIVOS_A_MANO[k]) + "</option>"; }).join("") + "</select></label>" +
      '<label class="campo fila-nota"><span>Nota (si es otro motivo)</span><input name="nota" maxlength="300" autocomplete="off"></label>' +
      '<button class="btn btn-primario" type="submit" id="filaMeterBtn">Meter a la fila</button>' +
      "</div>" +
      '<p id="filaPista" class="nota"></p><p id="filaMeterError" class="error" hidden></p></form>';
    form = $("filaFormMeter");
    if (antes) {
      ["bus", "punto", "hora", "motivo", "nota", "it"].forEach(function (k) { form[k].value = antes[k]; });
      if (antes.itSolo) form.it.setAttribute("data-sola", "1");
      if (form.bus.selectedOptions[0] && form.bus.selectedOptions[0].disabled) form.bus.value = "";
    }
    // La hora sale en la de ahora y se mantiene al día hasta que la persona la cambie.
    if (!antes || antes.horaSola || !form.hora.value) {
      form.hora.value = fmtHora.format(new Date()).replace(/[^\d:]/g, "");
      form.hora.setAttribute("data-sola", "1");
    }
    form.hora.addEventListener("input", function () { form.hora.removeAttribute("data-sola"); });
    form.it.addEventListener("change", function () { form.it.removeAttribute("data-sola"); pistaBusFila(); });
    form.bus.addEventListener("change", function () { sugerirSubida(form); pistaBusFila(); });
    form.punto.addEventListener("change", function () { sugerirSubida(form); pistaBusFila(); });
    sugerirSubida(form);
    pistaBusFila();
  }

  // En el aeropuerto: "Subió por" se ve, y si nadie lo ha escogido sale el del despacho de subida que trae el bus.
  function sugerirSubida(form) {
    var enAeropuerto = form.punto.value === PUNTO_POR_ITINERARIO;
    $("filaCampoIt").hidden = !enAeropuerto;
    if (!enAeropuerto || (form.it.value && form.it.getAttribute("data-sola") !== "1")) return;
    var sug = subidaDelBus(flotaPorBus(state.fila.flota)[form.bus.value]);
    form.it.value = sug;
    if (sug) form.it.setAttribute("data-sola", "1"); else form.it.removeAttribute("data-sola");
  }

  // Debajo del formulario: qué dice el GPS del bus escogido.
  function pistaBusFila() {
    var form = $("filaFormMeter"), pista = $("filaPista");
    if (!form || !pista) return;
    var b = flotaPorBus(state.fila.flota)[form.bus.value];
    if (!b) { pista.textContent = ""; return; }
    var hace = b.gps_en ? Date.now() - Date.parse(b.gps_en) : null;
    var texto = hace == null ? "El " + form.bus.value + " no tiene ningún reporte de GPS."
      : hace > 15 * 60000 ? "GPS del " + form.bus.value + ": el último reporte fue a las " + hora(b.gps_en) + " (" + haceTexto(hace) + ")."
      : "Ojo: el GPS del " + form.bus.value + " sí está reportando (" + haceTexto(hace) + "). Si está parqueado en el punto, el sistema lo debería meter solo en unos 10 minutos.";
    if (form.punto.value === PUNTO_POR_ITINERARIO) {
      texto += form.it.getAttribute("data-sola") === "1" && form.it.value
        ? " Subió por " + nombreSubida(form.it.value) + ": es el despacho que tiene en Sonar (cámbielo si subió por otro)."
        : " Escoja por qué itinerario subió: en el aeropuerto la fila va por itinerario.";
    }
    pista.textContent = texto;
  }

  async function meterAMano(form) {
    var err = $("filaMeterError");
    err.hidden = true;
    var bus = form.bus.value, punto = form.punto.value, motivo = form.motivo.value, nota = form.nota.value.trim();
    var it = punto === PUNTO_POR_ITINERARIO ? form.it.value : "";
    var llego = horaDeHoyAIso(form.hora.value);
    var malo = !bus ? "Escoja el bus." : !punto ? "Escoja el punto." :
      punto === PUNTO_POR_ITINERARIO && !it ? "Escoja por qué itinerario subió (la fila del aeropuerto va por itinerario)." :
      !llego ? "Escriba la hora en que llegó." :
      Date.now() - Date.parse(llego) > 6 * HORA_MS ? "La hora de llegada es de hace más de 6 horas." :
      motivo === "otro" && nota.length < 3 ? "Escriba por qué lo mete." : "";
    if (malo) { err.textContent = malo; err.hidden = false; return; }
    $("filaMeterBtn").disabled = true;
    try {
      var res = await conTiempo(client.rpc("fila_meter_a_mano", { p_interno: bus, p_punto: punto, p_llego_en: llego, p_motivo: motivo,
        p_nota: nota || null, p_itinerario_id: it || null }));
      if (res.error) throw res.error;
      aviso("Listo: el " + bus + " entra a la fila de " + punto + (it ? " (" + nombreSubida(it) + ")" : "") + " en menos de un minuto.");
      $("filaMeter").innerHTML = "";                  // el formulario sale limpio
      cargarFila(true);
    } catch (e) {
      err.textContent = textoError(e);
      err.hidden = false;
    } finally {
      if ($("filaMeterBtn")) $("filaMeterBtn").disabled = false;
    }
  }

  function abrirSacarAMano(id) {
    var x = (state.fila.aMano || []).filter(function (p) { return String(p.id) === String(id); })[0];
    if (!x) return;
    var opciones = ["Ya lo despacharon (por radio o sin Sonar)", "Se varó o salió de servicio", "Lo metí por error"];
    abrirHoja("Sacar el " + x.interno + " de la fila",
      "<p>El <strong>" + esc(x.interno) + "</strong> en " + esc(x.punto) + ", llegó a las " + esc(hora(x.llego_en)) + "." +
        (x.estado === "pedido" ? " Todavía no ha entrado: no entra." : " Sale de la fila en menos de un minuto.") + "</p>" +
      '<p class="nota">Queda anotado quién lo sacó y por qué. Si después vuelve al punto, se mete otra vez.</p>' +
      '<form id="formSacarAMano" novalidate><fieldset class="fila-motivos"><legend>Por qué</legend>' +
      opciones.map(function (o, i) {
        return '<label><input type="radio" name="motivo" value="' + esc(o) + '"' + (i ? "" : " checked") + "> " + esc(o) + "</label>";
      }).join("") + '<label><input type="radio" name="motivo" value=""> Otro</label></fieldset>' +
      '<label class="campo"><span>Escriba el motivo (si es otro)</span><textarea id="sacarAManoOtro" maxlength="300"></textarea></label>' +
      '<p id="sacarAManoError" class="error" hidden></p>' +
      '<div class="acciones"><button class="btn btn-peligro" type="submit" id="sacarAManoBtn">Sacar</button>' +
      '<button class="btn" type="button" data-cerrar-hoja>Cancelar</button></div></form>',
      function (caja) {
        caja.querySelector("#formSacarAMano").addEventListener("submit", async function (ev) {
          ev.preventDefault();
          var elegido = caja.querySelector('input[name="motivo"]:checked');
          var motivo = (elegido && elegido.value) || $("sacarAManoOtro").value.trim();
          if (motivo.length < 3) {
            $("sacarAManoError").textContent = "Escriba por qué lo saca.";
            $("sacarAManoError").hidden = false;
            return;
          }
          $("sacarAManoBtn").disabled = true;
          try {
            var res = await conTiempo(client.rpc("fila_sacar_a_mano", { p_id: x.id, p_motivo: motivo }));
            if (res.error) throw res.error;
            cerrarHoja();
            aviso(res.data === "fuera" ? "Listo: el " + x.interno + " no entra a la fila." : "Listo: el " + x.interno + " sale de la fila en menos de un minuto.");
            cargarFila(true);
          } catch (e) {
            $("sacarAManoError").textContent = textoError(e);
            $("sacarAManoError").hidden = false;
            $("sacarAManoBtn").disabled = false;
          }
        });
      });
  }

  // ================================================================ MOVILIDAD: la "Base de datos" de Movilidad 2026
  // Un renglón por bus y día con las mismas 25 columnas del Excel de movilidad, como lo sacaba la plantilla
  // 700control (github DesarrolloCombuses/700control) con el archivo de Sonar. Sale de lo que publica el programa
  // de la tarjeta, con la regla de 700control (decidida el 15-oct-2026):
  //   Sonar             = todo lo que contó la puerta entrando en el día: en los viajes y fuera del viaje a viaje
  //   Sin ruta          = lo que entró fuera del viaje a viaje (en la ruta sin viaje, y en el patio o el taller).
  //                       Ya va dentro de Sonar y de los ingresos: la columna solo lo muestra
  //   Descuento>20      = 0: sin tope
  //   Ajustes           = los que escriben aquí los despachadores (taller, despachador...) + los gestores con código
  //                       + lo que control corrigió en un viaje + los trasbordos que reportó el conductor del bus que
  //                       recibió los pasajeros (conductor_novedades, sql v11; desde el 16-oct-2026) + el personal de
  //                       la empresa que leyó el código del bus en cada viaje (sql v10; lo pidió el usuario el 16-oct-2026)
  //   Ingresos totales  = Sonar - Descuento>20 - Pasajeros metro - 2 x Viajes realizados - Ajustes
  //   Viajes realizados = los viajes con despacho (los sin despacho suman en Sonar, pero no restan)
  //   Pasajeros metro   = los usos del Mifare de ese bus (Cargar Metro: la plantilla metro o los archivos, más abajo)
  //   Salidas P1       = lo que contó bajando en los viajes + lo que bajó fuera de ellos;   Salidas P2 = 0
  //   Total salidas     = Salidas P1 + Salidas P2 - Pasajeros metro - 2 x Viajes realizados - Ajustes
  //   Dif               = Ingresos - Total salidas
  // El Metro y los 2 por viaje los pidió el usuario el 15-oct-2026 (el 703 del 1-oct: 163 - 31 - 18 = 114).
  // En el Excel, Ingresos, Total salidas y Dif van con esas fórmulas. Lo escrito a mano va en movilidad_ajustes y
  // los archivos planos (Metro, cívica) en movilidad_externos (almacentro/enturnes/sql/movilidad.sql, versión 2:
  // trae también las salidas fuera de los viajes). Sin ese SQL se ve igual, pero sin ajustes ni lo de fuera.
  var MOV_COLUMNAS = ["Vehiculo", "Ingresos totales", null, "Salidas P1", " Salidas P2", "Total salidas", "Dif", "Ruta",
    "Fecha", "Mes", "Año", "# Día", "Base", "Ajustes", "Sin ruta", "Barrial", "Pasajeros metro", "Descuento>20", "No labora",
    "Observaciones", "Sonar ", "Viajes realizados", "SUB-RUTA", "A-G", "Observaciones pasajero 20"];
  // En las observaciones van en este orden, como en el Excel ("Taller - Administrativo - Despachador").
  var MOV_MOTIVOS = ["Taller", "Administrativo", "Despachador", "Otro"];
  var MOV_MAX_DIAS = 62;
  var MOV_RUTA = "700";
  var MESES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre",
    "Noviembre", "Diciembre"];
  var DIAS_SEMANA = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
  var CAMPOS_MOV_BUS = "dia,interno,placa,programado,viajes,estado,aviso";
  var CAMPOS_MOV_ENTRADAS = ",entradas_sin_viaje,entradas_fuera_ruta";
  var CAMPOS_MOV_SALIDAS = ",salidas_sin_viaje,salidas_fuera_ruta";
  // En el Excel de movilidad el bus va como texto y con un espacio al final ("703 "), menos estos dos: así lo
  // agrupan las tablas dinámicas, y un "703" sin espacio saldría como otro bus.
  var MOV_SIN_ESPACIO = ["710", "756"];

  function textoDeError(err) { return String((err && ((err.code || "") + " " + (err.message || ""))) || ""); }
  function faltaTabla(err) {
    var m = textoDeError(err);
    return /PGRST205|42P01|Could not find the table|does not exist/i.test(m) && !/column/i.test(m);
  }
  function faltaColumna(err) { return /42703|PGRST204|column/i.test(textoDeError(err)); }

  function abrirMovilidad(desde, hasta) {
    var m = state.mov;
    var cambio = m.desde !== desde || m.hasta !== hasta;
    m.desde = desde;
    m.hasta = hasta;
    $("movDesde").value = desde;
    $("movHasta").value = hasta;
    actualizarPestanas();
    if (cambio || (!m.filas && !m.cargando)) {
      m.filas = null;
      m.error = null;
      if (cambio) m.filtro = filtroMovVacio();
      pintarMovilidad();
      cargarMovilidad();
    } else {
      pintarMovilidad();
    }
  }

  function rangoMovilidadMalo(m) {
    if (!esFecha(m.desde) || !esFecha(m.hasta)) return "Escoja las dos fechas.";
    if (m.desde > m.hasta) return "La fecha de inicio va antes que la final.";
    if (diasEntre(m.desde, m.hasta) >= MOV_MAX_DIAS) return "Máximo " + MOV_MAX_DIAS + " días a la vez.";
    return "";
  }

  async function cargarMovilidad() {
    var m = state.mov, desde = m.desde, hasta = m.hasta;
    if (rangoMovilidadMalo(m)) return pintarMovilidad();
    var listo = empezarCarga("Trayendo la movilidad del " + fechaCorta(desde) + " al " + fechaCorta(hasta) + "…");
    m.cargando = true;
    $("movExcel").disabled = true;
    function sigue() { return m.desde === desde && m.hasta === hasta; }
    try {
      var entradas = true, salidas = true, tablas = true, novError = null;
      function rango(q) { return q.gte("dia", desde).lte("dia", hasta); }
      function deBuses(campos) {
        return traerTodo(function () { return rango(client.from("tarjeta_buses_dia").select(campos)).order("dia").order("interno"); });
      }
      // Sin movilidad.sql, tarjeta_buses_dia no trae lo que entró y salió fuera de los viajes, ni están los ajustes.
      // Con la versión 1 trae lo que entró pero no lo que salió.
      var estados = deBuses(CAMPOS_MOV_BUS + CAMPOS_MOV_ENTRADAS + CAMPOS_MOV_SALIDAS).catch(function (err) {
        if (!faltaColumna(err)) throw err;
        salidas = false;
        return deBuses(CAMPOS_MOV_BUS + CAMPOS_MOV_ENTRADAS).catch(function (err2) {
          if (!faltaColumna(err2)) throw err2;
          entradas = false;
          return deBuses(CAMPOS_MOV_BUS);
        });
      });
      // Por tandas de 1.000: el orden tiene que ser por la llave, o una tanda repite o salta renglones.
      function deMovilidad(tabla, campos, orden) {
        return traerTodo(function () {
          return orden.reduce(function (q, c) { return q.order(c); }, rango(client.from(tabla).select(campos)));
        }).catch(function (err) {
          if (!faltaTabla(err)) throw err;
          tablas = false;
          return [];
        });
      }
      var res = await Promise.all([
        traerTodo(function () {
          return rango(client.from("v_tarjeta_viajes").select("dia,interno,clave,sin_despacho,pasajeros,pasajeros_sensor,subidas,recortados," +
            "estado_calculo" + (state.v8 ? ",gestores" : "") + (state.v10 ? ",viaje,personal,personal_detalle" : ""))).order("dia").order("interno").order("clave");
        }),
        traerTodo(function () { return rango(client.from("tarjeta_viajes").select("clave,bajadas")).order("clave"); }),
        estados,
        traerBases(desde, hasta).catch(function () { return null; }),
        deMovilidad("movilidad_ajustes", "*", ["id"]),
        deMovilidad("movilidad_externos", "dia,interno,fuente,cantidad,archivo,cargado_por_correo,cargado_en", ["dia", "interno", "fuente"]),
        traerTodo(function () { return rango(client.from("tarjeta_dia_manual").select("dia,interno,observaciones")).order("dia").order("interno"); })
          .catch(function () { return []; }),
        // Los trasbordos de las novedades del conductor (conductor_novedades, sql v11). Sin ella, no hay.
        traerTodo(function () {
          return rango(client.from("conductor_novedades").select(CAMPOS_NOVEDAD_MOV)).eq("tipo", "trasbordo").order("numero");
        }).catch(function (err) { if (!faltaTabla(err)) novError = err; return []; }),
      ]);
      if (!sigue()) return;
      m.datos = { viajes: res[0], bajadas: res[1], estados: res[2], porBus: res[3], ajustes: res[4], externos: res[5], manual: res[6],
        novedades: res[7] };
      m.novedadesError = novError;
      m.entradas = entradas;
      m.salidas = salidas;
      m.tablas = tablas;
      m.filas = armarMovilidad(m.datos);
      m.error = null;
      m.cargadoEn = Date.now();
      // Los despachos no realizados ya no salen en la pantalla (20-oct-2026): se revisan con el GPS solo al descargar el Excel.
      m.noRealizadosPromesa = null;
    } catch (err) {
      if (sigue()) m.error = err;
    } finally {
      listo();
      m.cargando = false;
      if (state.vista === "movilidad" && sigue()) pintarMovilidad();
    }
  }

  // Después de escribir o anular un ajuste: solo se vuelven a pedir los ajustes.
  async function recargarAjustesMov() {
    var m = state.mov, desde = m.desde, hasta = m.hasta;
    try {
      var ajustes = await traerTodo(function () {
        return client.from("movilidad_ajustes").select("*").gte("dia", desde).lte("dia", hasta).order("id");
      });
      if (m.desde !== desde || m.hasta !== hasta || !m.datos) return;
      m.datos.ajustes = ajustes;
      m.filas = armarMovilidad(m.datos);
    } catch (err) {
      aviso("Quedó guardado, pero no se pudo volver a traer: " + textoError(err), "mal");
    }
    if (state.vista === "movilidad") pintarMovilidad();
  }

  function armarMovilidad(d) {
    var bajadas = {}, filas = {};
    d.bajadas.forEach(function (x) { bajadas[x.clave] = n(x.bajadas); });
    function fila(dia, interno) {
      interno = String(interno == null ? "" : interno).trim();
      var k = dia + "|" + interno;
      return filas[k] || (filas[k] = {
        dia: dia, interno: interno, base: baseEn(d.porBus, interno, dia), viajes: 0, sd: 0, subidas: 0, bajadas: 0,
        recortados: 0, gestores: 0, pasajeros: 0, correccion: 0, enCurso: 0, sinViaje: null, fueraRuta: null,
        trasbordos: [], trasbordo: 0, personal: 0, personalViajes: [],
        salenSinViaje: null, salenFueraRuta: null,
        ajustes: [], manual: 0, metro: null, civica: null, estado: null, aviso: "", obs: "",
      });
    }
    d.estados.forEach(function (e) {
      if (e.interno === "PRUEBA") return;
      var r = fila(e.dia, e.interno);
      r.estado = e.estado;
      r.aviso = e.aviso || "";
      if (e.entradas_sin_viaje != null) r.sinViaje = n(e.entradas_sin_viaje);
      if (e.entradas_fuera_ruta != null) r.fueraRuta = n(e.entradas_fuera_ruta);
      if (e.salidas_sin_viaje != null) r.salenSinViaje = n(e.salidas_sin_viaje);
      if (e.salidas_fuera_ruta != null) r.salenFueraRuta = n(e.salidas_fuera_ruta);
    });
    d.viajes.forEach(function (v) {
      if (v.interno === "PRUEBA") return;
      var r = fila(v.dia, v.interno);
      r.viajes++;
      if (v.sin_despacho) r.sd++;
      r.subidas += n(v.subidas);
      r.bajadas += bajadas[v.clave] || 0;
      r.recortados += n(v.recortados);
      r.gestores += n(v.gestores);
      // El personal de la empresa que se registró en el viaje: el sensor lo contó y no es pasajero.
      if (n(v.personal)) {
        r.personal += n(v.personal);
        r.personalViajes.push({ viaje: v.viaje, sinDespacho: v.sin_despacho, cuantos: n(v.personal), detalle: v.personal_detalle || "" });
      }
      r.pasajeros += n(v.pasajeros);
      r.correccion += n(v.pasajeros_sensor) - n(v.pasajeros);   // control corrigió el conteo de un viaje
      if (v.estado_calculo === "en_curso") r.enCurso++;
    });
    d.ajustes.forEach(function (a) {
      var r = fila(a.dia, a.interno);
      r.ajustes.push(a);
      if (!a.anulado_en) r.manual += n(a.cantidad);
    });
    // El trasbordo va al bus que recibió los pasajeros: el sensor los contó otra vez.
    (d.novedades || []).forEach(function (x) {
      var r = fila(x.dia, x.interno);
      r.trasbordos.push(x);
      if (!x.anulado_en) r.trasbordo += n(x.cantidad);
    });
    // Con el archivo del Metro cargado para un día, el bus que no sale en él tuvo 0 (como en el Excel), no "—".
    var conMetro = {};
    d.externos.forEach(function (x) {
      fila(x.dia, x.interno)[x.fuente === "civica" ? "civica" : "metro"] = n(x.cantidad);
      if (x.fuente !== "civica") conMetro[x.dia] = true;
    });
    Object.keys(filas).forEach(function (k) { if (filas[k].metro == null && conMetro[filas[k].dia]) filas[k].metro = 0; });
    d.manual.forEach(function (x) {
      var r = filas[x.dia + "|" + String(x.interno).trim()];
      if (r && x.observaciones) r.obs = String(x.observaciones).trim();
    });
    return Object.keys(filas).map(function (k) { return calcularMovilidad(filas[k]); }).sort(function (a, b) {
      return a.dia < b.dia ? -1 : a.dia > b.dia ? 1 : compararInternos(a.interno, b.interno);
    });
  }

  function calcularMovilidad(r) {
    r.sinRuta = r.sinViaje == null && r.fueraRuta == null ? null : n(r.sinViaje) + n(r.fueraRuta);
    r.salenFuera = r.salenSinViaje == null && r.salenFueraRuta == null ? null : n(r.salenSinViaje) + n(r.salenFueraRuta);
    r.sonar = r.subidas + n(r.sinRuta);
    r.descuento = 0;                                  // Descuento>20 en cero: sin tope (15-oct-2026)
    r.ajuste = r.manual + r.gestores + r.correccion + r.trasbordo + r.personal;
    // Viajes realizados: solo los que tienen despacho. Los sin despacho Sonar los pone como "sin ruta": su gente
    // suma en Sonar, pero no restan (así coincide con la movilidad hecha con 700control, 15-oct-2026).
    r.viajesReal = r.viajes - r.sd;
    // Se restan el Metro y 2 por cada viaje, en los ingresos y en las salidas: la Dif no cambia (15-oct-2026).
    r.ingresos = r.sonar - r.descuento - n(r.metro) - 2 * r.viajesReal - r.ajuste;
    r.salidasP1 = r.bajadas + n(r.salenFuera);
    r.salidasP2 = 0;                                  // el sensor no separa las puertas
    r.salidas = r.salidasP1 + r.salidasP2 - n(r.metro) - 2 * r.viajesReal - r.ajuste;
    r.dif = r.ingresos - r.salidas;
    var partes = [];
    MOV_MOTIVOS.forEach(function (motivo) {
      var suyos = r.ajustes.filter(function (a) { return !a.anulado_en && a.motivo === motivo; });
      if (!suyos.length) return;
      if (motivo === "Otro") suyos.forEach(function (a) { partes.push(a.nota || "Otro"); });
      else partes.push(motivo);
    });
    r.trasbordos.forEach(function (x) {
      if (!x.anulado_en) partes.push("Trasbordo " + x.cantidad + " del " + x.interno_origen + " (N° " + x.numero + ")");
    });
    if (r.personal) partes.push("Personal de la empresa (" + r.personal + ")");
    if (r.gestores) partes.push(r.gestores === 1 ? "Gestor" : "Gestores");
    if (r.correccion) partes.push("Corrección de control");
    if (!r.viajes) partes.push("No laboró");
    if (r.obs) partes.push(r.obs);
    r.observaciones = partes.join(" - ");
    r.faltante = r.estado === "no_esta_en_sonar";
    return r;
  }

  function resumenMovilidadPorDia(filas) {
    var dias = {};
    filas.forEach(function (r) {
      var d = dias[r.dia] || (dias[r.dia] = { dia: r.dia, filas: [], buses: 0, trabajaron: 0, viajes: 0, viajesReal: 0, sd: 0, sonar: 0,
        sinRuta: null, salenFuera: null, descuento: 0, ajuste: 0, gestores: 0, trasbordo: 0, personal: 0, ingresos: 0, salidasP1: 0, salidas: 0, dif: 0,
        metro: null, enCurso: 0 });
      d.filas.push(r);
      d.buses++;
      if (r.viajes) d.trabajaron++;
      ["viajes", "viajesReal", "sd", "sonar", "descuento", "ajuste", "gestores", "trasbordo", "personal", "ingresos", "salidasP1", "salidas", "dif", "enCurso"].forEach(function (c) { d[c] += r[c]; });
      if (r.sinRuta != null) d.sinRuta = n(d.sinRuta) + r.sinRuta;
      if (r.salenFuera != null) d.salenFuera = n(d.salenFuera) + r.salenFuera;
      if (r.metro != null) d.metro = n(d.metro) + r.metro;
    });
    return Object.keys(dias).sort().map(function (k) { return dias[k]; });
  }

  // Los días del rango con viajes que todavía no tienen el Metro (la cívica) cargado: en esos los Ingresos y el Total
  // salidas salen sin restarlo (lo pidió el usuario el 22-oct-2026: "esto es importante").
  function diasSinMetro(dias) {
    var conViajes = dias.filter(function (d) { return d.trabajaron; });
    return { conViajes: conViajes, faltan: conViajes.filter(function (d) { return d.metro == null; }).map(function (d) { return d.dia; }) };
  }
  function diaMetro(dia) {
    var s = diaSemana(dia).slice(0, 3) + " " + fechaCorta(dia);
    return dia === diaDeHoy() ? s + " (hoy)" : s;
  }

  function numMov(x) { return x == null ? "—" : miles(x) === "0" ? "0" : (x < 0 ? "−" : "") + miles(x); }
  function diaSemana(dia) { return DIAS_SEMANA[new Date(dia + "T12:00:00Z").getUTCDay()]; }
  function fechaMov(dia) { var p = dia.split("-"); return p[2] + "/" + p[1] + "/" + p[0]; }   // 14/10/2026, como 700control
  // ---------------------------------------------------------------- despachos no realizados (15-oct-2026)
  // Un despacho NO se realizó cuando Sonar lo canceló Y el recorrido GPS muestra que el bus anduvo menos de la
  // mitad de lo normal de su itinerario (lo decidió el usuario). Que Sonar lo cancele solo no basta: del 1 al 14 de
  // octubre, 674 de 920 cancelados anduvieron la ruta completa, muchos con gente; y lo que no se canceló siempre la
  // anduvo. Ejemplo: el 703 del 1-oct, viaje 3, despachado a las 10:32 a. m.: 0 km en 1 minuto, nadie subió, y a las 10:35
  // lo despacharon otra vez. Siguen contando en Viajes realizados de la movilidad (también lo decidió él): solo se
  // ven. Los cancelados sin recorrido GPS van aparte: de esos no se sabe.
  // Los km normales son la mediana de cada itinerario del 1 al 14 de octubre; uno que no esté aquí usa 22 km.
  var KM_NORMAL = { aeropuertotunelccsandiego: 22, aeropuertotunelexposicionesnutibara: 25, aeropuertoautopistaterminalnorte: 40,
    almacentrotunelaeropuerto: 22, nutibaraexposicionestunelaeropuerto: 24, terminalnorteautopistaaeropuerto: 39,
    ccsandiegotunelaeropuerto: 21 };
  var KM_NORMAL_OTRO = 22;
  function kmNormal(itinerario) { return KM_NORMAL[String(itinerario || "").toLowerCase().replace(/[^a-z]/g, "")] || KM_NORMAL_OTRO; }
  // Sube al aeropuerto o baja de él: el nombre del itinerario empieza por donde arranca ("Aeropuerto-Tunel-ccsandiego"
  // baja; "Almacentro-Tunel-Aeropuerto" sube). Igual que sentido_de en el programa de la oficina.
  function sentidoDe(itinerario) {
    var partes = String(itinerario || "").toLowerCase().replace(/_/g, "-").split("-")
      .map(function (p) { return p.trim(); }).filter(Boolean);
    if (!partes.length) return "";
    if (partes[0].indexOf("aeropuerto") >= 0 || partes[0] === "aero" || partes[0] === "aereopuerto") return "bajada";
    if (partes.slice(1).some(function (p) { return p.indexOf("aeropuerto") >= 0; })) return "subida";
    return "";
  }
  var SENTIDO_TEXTO = { subida: "Sube al aeropuerto", bajada: "Baja del aeropuerto", "": "Sin sentido" };
  // Los km de un recorrido GPS ([[lat, lon], ...]).
  function kmDe(puntos) {
    var t = 0, rad = Math.PI / 180;
    for (var i = 1; i < puntos.length; i++) {
      var a = puntos[i - 1], b = puntos[i];
      var x = (b[1] - a[1]) * rad * Math.cos((a[0] + b[0]) / 2 * rad), y = (b[0] - a[0]) * rad;
      t += 6371 * Math.sqrt(x * x + y * y);
    }
    return t;
  }
  function kmTexto(km) { return km == null ? "—" : (Math.round(km * 10) / 10).toFixed(1).replace(".", ","); }

  // Los cancelados en Sonar del rango, con su recorrido GPS: { lista: no realizados, sinGps: cancelados sin recorrido }.
  async function traerNoRealizados(desde, hasta) {
    var cancelados = await traerTodo(function () {
      return client.from("tarjeta_viajes").select("clave,dia,interno,viaje_n,itinerario,despacho_en,llego_en,subidas,bajadas")
        .gte("dia", desde).lte("dia", hasta).eq("cancelado_sonar", true).eq("sin_despacho", false).order("clave");
    });
    var recorridos = {};
    for (var i = 0; i < cancelados.length; i += 100) {
      var claves = cancelados.slice(i, i + 100).map(function (x) { return x.clave; });
      var r = await conTiempo(client.from("tarjeta_recorridos").select("clave,recorrido").in("clave", claves));
      if (r.error) throw r.error;
      (r.data || []).forEach(function (x) { recorridos[x.clave] = x.recorrido; });
    }
    var lista = [], sinGps = [];
    cancelados.forEach(function (x) {
      if (x.interno === "PRUEBA") return;
      var d = {
        clave: x.clave, dia: x.dia, interno: String(x.interno).trim(), viaje: x.viaje_n, despacho_en: x.despacho_en,
        itinerario: x.itinerario || "", sentido: sentidoDe(x.itinerario), subidas: n(x.subidas), bajadas: n(x.bajadas),
        kmNormal: kmNormal(x.itinerario), km: recorridos[x.clave] ? kmDe(leerPolilinea(recorridos[x.clave])) : null,
        minutos: x.llego_en ? Math.round((Date.parse(x.llego_en) - Date.parse(x.despacho_en)) / 60000) : null,
      };
      if (d.km == null) sinGps.push(d);
      else if (d.km < d.kmNormal / 2) lista.push(d);
    });
    function orden(a, b) { return a.dia < b.dia ? -1 : a.dia > b.dia ? 1 : Date.parse(a.despacho_en) - Date.parse(b.despacho_en); }
    return { lista: lista.sort(orden), sinGps: sinGps.sort(orden) };
  }

  function filtroMovVacio() { return { dia: "", base: "", difNeg: false, metro20: false, texto: "", vehiculos: [] }; }

  // Lo que dejan ver los filtros, como en 700control: día, base, Dif < 0, Metro > 20, el texto y los vehículos.
  function filtrarMovilidad(filas) {
    var f = state.mov.filtro;
    var texto = f.texto.trim().toLowerCase();
    return filas.filter(function (r) {
      if (f.dia && r.dia !== f.dia) return false;
      if (f.base && String(r.base || "") !== f.base) return false;
      if (f.difNeg && !(r.dif < 0)) return false;
      if (f.metro20 && !(n(r.metro) > 20)) return false;
      if (f.vehiculos.length && f.vehiculos.indexOf(r.interno) < 0) return false;
      if (texto && celdasMov(r).join(" ").toLowerCase().indexOf(texto) < 0) return false;
      return true;
    });
  }

  // El renglón como se ve en la pantalla: las columnas de la Base de datos, sin la que no tiene título (la C).
  var MOV_TITULOS = ["Vehiculo", "Ingresos totales", "Salidas P1", "Salidas P2", "Total salidas", "Dif", "Ruta", "Fecha", "Mes",
    "Año", "# Día", "Base", "Ajustes", "Sin ruta", "Barrial", "Pasajeros metro", "Descuento>20", "No labora", "Observaciones",
    "Sonar", "Viajes realizados", "SUB-RUTA", "A-G", "Observaciones pasajero 20"];
  var MOV_COLOR_TITULO = { "Sin ruta": "x-sinruta", "Barrial": "x-barrial", "Pasajeros metro": "x-metro", "Descuento>20": "x-desc" };
  var MOV_NUMEROS = ["Ingresos totales", "Salidas P1", "Salidas P2", "Total salidas", "Dif", "Año", "Ajustes", "Sin ruta",
    "Pasajeros metro", "Descuento>20", "Sonar", "Viajes realizados"];
  function celdasMov(r) {
    var f = new Date(r.dia + "T12:00:00Z");
    return [r.interno, r.ingresos, r.salidasP1, r.salidasP2, r.salidas, r.dif, MOV_RUTA, fechaMov(r.dia), MESES[f.getUTCMonth()],
      f.getUTCFullYear(), DIAS_SEMANA[f.getUTCDay()], baseNumero(r.base), r.ajuste, r.sinRuta, "", r.metro, r.descuento, "",
      r.observaciones || "", r.sonar, r.viajesReal, "", "", r.faltante ? "Vehículo faltante" : ""];
  }

  function pintarMovilidad() {
    var m = state.mov, cuerpo = $("movCuerpo");
    var malo = rangoMovilidadMalo(m);
    $("movMifare").hidden = !(state.revisor && m.tablas);       // cargar el Metro: solo los despachadores
    $("movSub").textContent = malo ? "Un renglón por bus y día, como la Base de datos de Movilidad 2026." :
      "Ruta " + MOV_RUTA + " · del " + fechaCorta(m.desde) + " al " + fechaCorta(m.hasta) + " · cada día va " + textoCorte() + ".";
    if (malo || !m.filas) {
      $("movExcel").disabled = true;
      $("movFiltros").hidden = true;
      $("movTabla").innerHTML = "";
      cuerpo.innerHTML = malo ? '<p class="vacio">' + esc(malo) + "</p>"
        : m.error ? cajaError("No se pudo traer la movilidad: " + textoError(m.error), "recargar-movilidad")
        : '<p class="cargando">Trayendo los viajes y los buses de esos días…</p>';
      return;
    }
    $("movExcel").disabled = !m.filas.length;
    var dias = resumenMovilidadPorDia(m.filas);
    var t = resumenMovilidadPorDia(m.filas.map(function (r) { return Object.assign({}, r, { dia: "todo" }); }))[0];
    var html = "";
    var falta = !m.tablas
      ? "Falta correr <strong>movilidad.sql</strong> en Supabase: sin él no se pueden escribir los ajustes ni cargar el Metro, y Sonar sale solo con lo de los viajes."
      : !m.entradas ? "Sonar sale solo con lo de los viajes: el programa de la oficina todavía no ha publicado lo que entró fuera de ellos (Sin ruta)."
      : !m.salidas ? "Falta correr otra vez <strong>movilidad.sql</strong> (la versión 2) en Supabase: sin ella, Salidas P1 sale solo con lo que bajó en los viajes, y la Dif de los buses que movieron gente fuera del viaje a viaje sale alta."
      : dias.some(function (d) { return d.sinRuta == null; }) ? "Algunos días no tienen lo que entró fuera del viaje a viaje (Sin ruta): en esos, Sonar sale solo con lo de los viajes. Se completan recargando esos días con el programa nuevo."
      : dias.some(function (d) { return d.salenFuera == null; }) ? "Algunos días no tienen lo que bajó fuera de los viajes: en esos, Salidas P1 sale solo con lo de los viajes y la Dif puede salir alta. Se completan recargando esos días con el programa nuevo."
      : "";
    if (falta) html += '<p class="aviso-programa">' + falta + "</p>";
    if (m.novedadesError) html += '<p class="aviso-programa">No se pudieron traer los trasbordos de las novedades (' + esc(textoError(m.novedadesError)) +
      "): los Ajustes salen sin ellos.</p>";
    var sm = diasSinMetro(dias);
    if (m.tablas && sm.conViajes.length) {
      var quien = state.revisor ? "Se carga con el botón <strong>Cargar Metro</strong>, arriba." : "Lo cargan los despachadores con el botón Cargar Metro.";
      html += '<div class="mov-metro" id="movMetroFalta" data-tono="' + (sm.faltan.length ? "mal" : "ok") + '">' +
        (sm.faltan.length
          ? "<p><strong>Metro (cívica): " + (sm.faltan.length === 1 ? "falta por cargar 1 día" : "faltan por cargar " + sm.faltan.length + " días") +
            "</strong> de " + sm.conViajes.length + " con viajes en estas fechas.</p>" +
            '<div class="chips">' + sm.faltan.map(function (dia) { return chip("mal", diaMetro(dia)); }).join("") + "</div>" +
            '<p class="menor">Mientras no se cargue, esos días los Ingresos totales y el Total salidas salen sin restar los Pasajeros metro. ' + quien + "</p>"
          : "<p><strong>Metro (cívica): todos los días cargados</strong> (" + sm.conViajes.length + " de " + sm.conViajes.length + " con viajes en estas fechas).</p>") +
        "</div>";
    }
    if (t) {
      html += '<div class="totales">' +
        '<div class="total"><span>Días</span><strong>' + dias.length + "</strong><small>" + miles(t.buses) + " renglones bus-día</small></div>" +
        '<div class="total"><span>Viajes realizados</span><strong>' + miles(t.viajesReal) + "</strong><small>con despacho; " + miles(t.sd) +
          " sin despacho no restan</small></div>" +
        '<div class="total"><span>Sonar</span><strong>' + numMov(t.sonar) + "</strong><small>Sin ruta: " + numMov(t.sinRuta) + "</small></div>" +
        '<div class="total"><span>Ajustes</span><strong>' + numMov(t.ajuste) + "</strong><small>" +
          ([t.trasbordo ? numMov(t.trasbordo) + " de trasbordos" : "", t.personal ? numMov(t.personal) + " del personal de la empresa" : "",
            t.gestores ? numMov(t.gestores) + " de gestores con código" : ""]
            .filter(Boolean).join(" · ") || "escritos por los despachadores") + "</small></div>" +
        '<div class="total" data-tono="bien"><span>Ingresos totales</span><strong>' + numMov(t.ingresos) + "</strong><small>Total salidas " +
          numMov(t.salidas) + " · Dif " + numMov(t.dif) + "</small></div>" +
        '<div class="total"' + (sm.faltan.length ? ' data-tono="mal"' : "") + "><span>Pasajeros metro</span><strong>" + numMov(t.metro) + "</strong><small>" +
          (t.metro == null ? "todavía no se ha cargado el archivo"
            : (sm.conViajes.length - sm.faltan.length) + " de " + sm.conViajes.length + " días cargados") + "</small></div>" +
        "</div>";
    }
    var hoy = diaDeHoy(), elegido = m.filtro.dia;
    html += '<details class="mov-resumen" id="movResumen"' + (m.resumenAbierto ? " open" : "") + "><summary>Resumen por día</summary>" +
      '<div class="tabla-caja"><table class="tabla-mov-dias"><thead><tr><th>Día</th><th class="n">Buses</th><th class="n">Viajes</th>' +
      '<th class="n">Sonar</th><th class="n">Sin ruta</th><th class="n">Ajustes</th><th class="n">Ingresos</th>' +
      '<th class="n">Total salidas</th><th class="n">Dif</th><th class="n">Metro</th><th></th></tr></thead><tbody>';
    if (!dias.length) html += '<tr><td colspan="11" class="vacio">No hay nada publicado en esas fechas.</td></tr>';
    dias.forEach(function (d) {
      html += '<tr class="fila-link' + (elegido === d.dia ? " elegida" : "") + '" tabindex="0" data-mov-dia="' + esc(d.dia) + '">' +
        "<td><strong>" + esc(fechaCorta(d.dia)) + '</strong><span class="menor">' + esc(diaSemana(d.dia)) + "</span></td>" +
        '<td class="n">' + d.trabajaron + "/" + d.buses + '</td><td class="n">' + d.viajesReal + '</td><td class="n">' + numMov(d.sonar) +
        '</td><td class="n">' + numMov(d.sinRuta) + '</td><td class="n">' + numMov(d.ajuste) +
        '</td><td class="n"><strong>' + numMov(d.ingresos) + '</strong></td><td class="n">' + numMov(d.salidas) +
        '</td><td class="n">' + numMov(d.dif) + '</td><td class="n">' +
        (d.metro == null && d.trabajaron && m.tablas ? chip("mal", "Falta") : numMov(d.metro)) + "</td><td>" +
        (d.dia === hoy || d.enCurso ? chip("revisa", d.dia === hoy ? "Hoy: todavía cambia" : "Con viajes en camino") : "") + "</td></tr>";
    });
    html += "</tbody></table></div></details>";
    cuerpo.innerHTML = html;
    pintarFiltrosMov(dias);
    pintarTablaMov();
  }

  function pintarFiltrosMov(dias) {
    var m = state.mov, f = m.filtro;
    var bases = {};
    m.filas.forEach(function (r) { if (r.base) bases[r.base] = true; });
    if (f.dia && !dias.some(function (d) { return d.dia === f.dia; })) f.dia = "";
    if (f.base && !bases[f.base]) f.base = "";
    $("movDia").innerHTML = '<option value="">Todos los días</option>' + dias.map(function (d) {
      return '<option value="' + esc(d.dia) + '">' + esc(diaSemana(d.dia) + " " + fechaMov(d.dia)) + "</option>";
    }).join("");
    $("movDia").value = f.dia;
    $("movBase").innerHTML = '<option value="">Todas las bases</option>' + Object.keys(bases).sort(function (a, b) {
      return a.localeCompare(b, "es", { numeric: true });
    }).map(function (b) { return '<option value="' + esc(b) + '">' + esc(b) + "</option>"; }).join("");
    $("movBase").value = f.base;
    $("movDifNeg").setAttribute("aria-pressed", String(f.difNeg));
    $("movMetro20").setAttribute("aria-pressed", String(f.metro20));
    if ($("movBuscar").value !== f.texto) $("movBuscar").value = f.texto;
    $("movVehiculos").textContent = f.vehiculos.length ? "Vehículos: " + f.vehiculos.length : "Vehículos: todos";
    $("movFiltros").hidden = !m.filas.length;
  }

  // La Base de datos en la pantalla: las mismas columnas del Excel y, abajo, los totales de lo que se ve.
  function pintarTablaMov() {
    var m = state.mov;
    if (!m.filas || !m.filas.length) { $("movTabla").innerHTML = ""; return; }
    var filas = filtrarMovilidad(m.filas);
    var puede = state.revisor && m.tablas;
    var suma = {};
    var html = '<p class="pie">' + (filas.length === m.filas.length ? miles(filas.length) + " renglones" :
      miles(filas.length) + " de " + miles(m.filas.length) + " renglones (con los filtros)") +
      (m.cargadoEn ? " · actualizado a las " + fmtHora.format(new Date(m.cargadoEn)) : "") + "</p>" +
      '<div class="tabla-caja"><table class="tabla-mov"><thead><tr>' + MOV_TITULOS.map(function (c, i) {
        var clases = [i === 0 ? "fijo" : "", MOV_NUMEROS.indexOf(c) >= 0 ? "n" : "", MOV_COLOR_TITULO[c] || ""].filter(Boolean).join(" ");
        return "<th" + (clases ? ' class="' + clases + '"' : "") + ">" + esc(c) + "</th>";
      }).join("") + "</tr></thead><tbody>";
    if (!filas.length) html += '<tr><td colspan="' + MOV_TITULOS.length + '" class="vacio">Ningún renglón con esos filtros.</td></tr>';
    filas.forEach(function (r) {
      var c = celdasMov(r);
      MOV_TITULOS.forEach(function (t, i) { if (MOV_NUMEROS.indexOf(t) >= 0 && t !== "Año" && c[i] != null) suma[t] = n(suma[t]) + c[i]; });
      var vigentes = r.ajustes.filter(function (a) { return !a.anulado_en; });
      var boton = puede || r.ajustes.length || r.trasbordos.length || r.personal
        ? ' <button class="btn btn-chico" type="button" data-mov-ajuste="' + esc(r.interno) + '" data-mov-ajuste-dia="' + esc(r.dia) + '">' +
          (puede ? (vigentes.length ? "Cambiar" : "+ Ajuste") : "Ver") + "</button>" : "";
      html += "<tr" + (r.viajes ? "" : ' class="apagado"') + ">" + MOV_TITULOS.map(function (t, i) {
        var v = c[i];
        if (i === 0) return '<td class="fijo"><a class="bus-num" href="#/bus/' + encodeURIComponent(r.interno) + "/" + r.dia + '">' + esc(v) + "</a></td>";
        if (t === "Ingresos totales") return '<td class="n"><strong>' + numMov(v) + "</strong></td>";
        if (t === "Dif") return '<td class="n' + (v > 30 ? " dif-alta" : "") + '">' + numMov(v) + "</td>";
        if (t === "Ajustes") return '<td class="n mov-ajustes">' + numMov(v) + boton + "</td>";
        if (t === "Viajes realizados") return '<td class="n">' + v + (r.sd ? '<span class="menor">+' + r.sd + " sin desp.</span>" : "") + "</td>";
        if (t === "Año") return '<td class="n">' + v + "</td>";
        if (MOV_NUMEROS.indexOf(t) >= 0) return '<td class="n">' + numMov(v) + "</td>";
        return "<td" + (t === "Observaciones" ? ' class="obs"' : "") + ">" + esc(v == null ? "" : v) + "</td>";
      }).join("") + "</tr>";
    });
    html += "</tbody>";
    if (filas.length) {
      html += "<tfoot><tr>" + MOV_TITULOS.map(function (t, i) {
        if (i === 0) return '<td class="fijo">Total</td>';
        if (t === "Año" || MOV_NUMEROS.indexOf(t) < 0) return "<td></td>";
        return '<td class="n">' + (suma[t] == null ? "—" : numMov(suma[t])) + "</td>";
      }).join("") + "</tr></tfoot>";
    }
    html += "</table></div>" +
      '<p class="pie">Ingresos totales = Sonar − Descuento&gt;20 − Pasajeros metro − 2 × Viajes realizados − Ajustes. ' +
      "Total salidas = Salidas P1 + Salidas P2 − Pasajeros metro − 2 × Viajes realizados − Ajustes. Dif = Ingresos − Total salidas. Sin ruta (lo de fuera del viaje a viaje) ya va dentro de Sonar. " +
      "Viajes realizados cuenta los viajes con despacho: los sin despacho suman en Sonar, pero no restan." +
      (puede ? " Los ajustes se escriben con el botón de cada bus." : "") + "</p>";
    $("movTabla").innerHTML = html;
  }

  function abrirVehiculosMov() {
    var m = state.mov;
    if (!m.filas) return;
    var internos = [];
    m.filas.forEach(function (r) { if (internos.indexOf(r.interno) < 0) internos.push(r.interno); });
    internos.sort(compararInternos);
    var elegidos = m.filtro.vehiculos;
    abrirHoja("Seleccionar vehículos",
      '<div class="vehiculos-grid">' + internos.map(function (i) {
        return '<label><input type="checkbox" value="' + esc(i) + '"' + (!elegidos.length || elegidos.indexOf(i) >= 0 ? " checked" : "") +
          "> " + esc(i) + "</label>";
      }).join("") + "</div>" +
      '<div class="acciones"><button class="btn" type="button" id="vehTodos">Todos</button>' +
      '<button class="btn" type="button" id="vehNinguno">Ninguno</button>' +
      '<button class="btn btn-primario" type="button" id="vehAplicar">Aplicar</button></div>',
      function (caja) {
        function marcar(si) { Array.prototype.forEach.call(caja.querySelectorAll("input[type=checkbox]"), function (c) { c.checked = si; }); }
        caja.querySelector("#vehTodos").addEventListener("click", function () { marcar(true); });
        caja.querySelector("#vehNinguno").addEventListener("click", function () { marcar(false); });
        caja.querySelector("#vehAplicar").addEventListener("click", function () {
          var marcados = Array.prototype.map.call(caja.querySelectorAll("input[type=checkbox]:checked"), function (c) { return c.value; });
          m.filtro.vehiculos = marcados.length === internos.length ? [] : marcados;     // ninguno o todos: sin filtro
          cerrarHoja();
          pintarMovilidad();
        });
      });
  }

  // ---------------------------------------------------------------- el Metro: la plantilla o los archivos del Mifare
  // Dos formas de cargar los Pasajeros metro (15-oct-2026):
  //   - LA PLANTILLA METRO (la que armó el usuario): una hoja con las columnas fecha, vehiculo y total, un renglón por
  //     bus y día. Se guarda tal cual: la fecha es el día de la movilidad y el vehículo es el número del bus.
  //   - Los LiquidacionUsosTransporteMifare DD-MM-AAAA.xlsx (uno por día, o varios en un .zip), hoja "Liquidación Usos
  //     Transporte": un renglón por equipo (la placa del bus) y tipo de recorrido, con su "Total Cantidad". Van al día
  //     del nombre, como en la plantilla: el "01-10" (usos del 30-sep 2:30 a. m. al 01-oct 2:29 a. m.) es el 1 de
  //     octubre. La placa se pasa a bus con las placas de Sonar (la tabla de los archivos tenía cambiados 708 con 757
  //     y 723 con 751: el 757 no trabajó el 9 ni el 10 de octubre y "su" placa tuvo usos).
  // Cargar otra vez el mismo día lo reemplaza: el bus que ya no sale queda en 0.
  function numeroMifare(x) { var v = Number(x); return isFinite(v) ? v : 0; }
  function textoCelda(c) { return String(c == null ? "" : c).trim(); }
  function sinTildes(c) { return textoCelda(c).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, ""); }
  function dosCifras(x) { return ("0" + x).slice(-2); }

  // La liquidación del Mifare; null si el libro no la tiene.
  function leerMifare(libro) {
    var filas = null, iCab = -1;
    libro.SheetNames.some(function (nombre) {
      var f = XLSX.utils.sheet_to_json(libro.Sheets[nombre], { header: 1, defval: null, raw: true });
      var i = f.findIndex(function (r) {
        var t = (r || []).map(textoCelda);
        return t.indexOf("Equipo") >= 0 && t.indexOf("Total Cantidad") >= 0;
      });
      if (i < 0) return false;
      filas = f;
      iCab = i;
      return true;
    });
    if (!filas) return null;
    var arriba = filas.slice(0, iCab).map(function (r) { return (r || []).map(textoCelda).join(" "); }).join(" ").replace(/\s+/g, " ");
    var m = /Fecha de Uso de (\d{1,2})\/(\d{1,2})\/(\d{4})/i.exec(arriba);
    if (!m) throw new Error("no dice de qué fecha son los usos (\"Fecha de Uso de ...\")");
    var rango = (/Fecha de Uso de \S+ \S+ a \S+ \S+/i.exec(arriba) || [m[0]])[0];
    // El día de la movilidad es el del final del rango (el del nombre del archivo), como en la plantilla metro.
    var fin = /Fecha de Uso de \S+(?: \S+)? a (\d{1,2})\/(\d{1,2})\/(\d{4})/i.exec(arriba);
    var dia = fin ? fin[3] + "-" + dosCifras(fin[2]) + "-" + dosCifras(fin[1])
      : sumarDias(m[3] + "-" + dosCifras(m[2]) + "-" + dosCifras(m[1]), 1);
    var cab = filas[iCab].map(textoCelda);
    var arribaCab = filas[iCab - 1] || [];
    var iEq = cab.indexOf("Equipo"), iTot = cab.indexOf("Total Cantidad"), iEmp = cab.indexOf("Empresa"), iVal = cab.indexOf("Total Valor");
    var tipos = [];
    arribaCab.forEach(function (c, j) { if (textoCelda(c) && cab[j] === "Cantidad") tipos.push({ nombre: textoCelda(c), j: j }); });
    var por = {}, total = 0;
    filas.slice(iCab + 1).forEach(function (r) {
      var placa = textoCelda(r && r[iEq]).toUpperCase();
      if (!placa) return;                                         // el renglón de los totales
      if (iEmp >= 0 && textoCelda(r[iEmp]) && textoCelda(r[iEmp]).toUpperCase() !== "COMBUSES") return;
      var p = por[placa] || (por[placa] = { cantidad: 0, valor: 0, tipos: {} });
      var c = numeroMifare(r[iTot]);
      p.cantidad += c;
      total += c;
      if (iVal >= 0) p.valor += numeroMifare(r[iVal]);
      tipos.forEach(function (t) { var x = numeroMifare(r[t.j]); if (x) p.tipos[t.nombre] = (p.tipos[t.nombre] || 0) + x; });
    });
    return { dia: dia, rango: rango, por: por, total: total };
  }

  // La fecha de la plantilla: fecha de Excel (número), o texto dd/mm/aaaa o aaaa-mm-dd.
  function diaDePlantilla(v) {
    if (typeof v === "number" && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
    var t = textoCelda(v), m;
    if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t))) return m[1] + "-" + dosCifras(m[2]) + "-" + dosCifras(m[3]);
    if ((m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4}|\d{2})$/.exec(t))) return (m[3].length === 2 ? "20" + m[3] : m[3]) + "-" + dosCifras(m[2]) + "-" + dosCifras(m[1]);
    return null;
  }

  // La plantilla metro: la hoja que tenga en un mismo renglón fecha, vehiculo y total; null si el libro no la tiene.
  // Si un renglón no tiene bien la fecha, el vehículo o el total, no se carga nada del archivo (se diría que el bus
  // tuvo 0).
  function leerPlantillaMetro(libro) {
    var res = null;
    libro.SheetNames.some(function (nombre) {
      var f = XLSX.utils.sheet_to_json(libro.Sheets[nombre], { header: 1, defval: null, raw: true });
      for (var i = 0; i < Math.min(f.length, 15); i++) {
        var cab = (f[i] || []).map(sinTildes);
        var iF = cab.indexOf("fecha"), iV = cab.indexOf("vehiculo"), iT = cab.indexOf("total");
        if (iF < 0 || iV < 0 || iT < 0) continue;
        var dias = {}, malos = [];
        f.slice(i + 1).forEach(function (r, j) {
          r = r || [];
          var bus = textoCelda(r[iV]).replace(/\.0+$/, "");
          if (!bus && r[iF] == null && r[iT] == null) return;     // renglón vacío
          var dia = diaDePlantilla(r[iF]), c = Number(r[iT]);
          if (!dia || !bus || r[iT] == null || textoCelda(r[iT]) === "" || !isFinite(c) || c < 0) { malos.push(i + j + 2); return; }
          var d = dias[dia] || (dias[dia] = { por: {}, total: 0 });
          d.por[bus] = (d.por[bus] || 0) + c;
          d.total += c;
        });
        res = { hoja: nombre, dias: dias, malos: malos };
        return true;
      }
      return false;
    });
    return res;
  }

  // Los .xlsx sueltos y los que vengan dentro de un .zip (la herramienta del Excel también abre el zip).
  async function leerArchivosMetro(lista) {
    var leidos = [], errores = [];
    function uno(nombre, bytes) {
      try {
        var libro = XLSX.read(bytes, { type: "array" });
        var x = leerMifare(libro);
        if (x) { leidos.push(Object.assign({ archivo: nombre }, x)); return; }
        var p = leerPlantillaMetro(libro);
        if (!p) throw new Error("no es la plantilla metro (fecha, vehiculo, total) ni la liquidación del Mifare (con Equipo y Total Cantidad)");
        if (p.malos.length) {
          throw new Error("en la plantilla, " + (p.malos.length === 1 ? "el renglón " : "los renglones ") + p.malos.slice(0, 8).join(", ") +
            (p.malos.length > 8 ? "…" : "") + " no tienen bien la fecha, el vehículo o el total. Corríjalos y vuelva a cargarla");
        }
        var dias = Object.keys(p.dias).sort();
        if (!dias.length) throw new Error("la plantilla no trae renglones");
        dias.forEach(function (dia) {
          leidos.push({ archivo: nombre, dia: dia, rango: "Plantilla metro", plantilla: true, porBus: p.dias[dia].por, total: p.dias[dia].total });
        });
      } catch (err) {
        errores.push(nombre + ": " + (err.message || err));
      }
    }
    for (var i = 0; i < lista.length; i++) {
      var f = lista[i];
      var bytes = new Uint8Array(await f.arrayBuffer());
      if (/\.zip$/i.test(f.name)) {
        try {
          var z = XLSX.CFB.read(bytes, { type: "array" });
          var adentro = z.FileIndex.filter(function (e) { return /\.xlsx$/i.test(e.name) && e.content && e.content.length; });
          if (!adentro.length) errores.push(f.name + ": no trae archivos .xlsx");
          adentro.forEach(function (e) { uno(e.name, e.content); });
        } catch (err) {
          errores.push(f.name + ": no se pudo abrir el zip");
        }
      } else {
        uno(f.name, bytes);
      }
    }
    return { leidos: leidos, errores: errores };
  }

  // Lo que Sonar sabe de esos días (tarjeta_buses_dia): placa -> bus (la del día más cercano) y los viajes de cada bus.
  async function sonarDeLosDias(dias) {
    var desde = sumarDias(dias[0], -20), hasta = sumarDias(dias[dias.length - 1], 20);
    var filas = await traerTodo(function () {
      return client.from("tarjeta_buses_dia").select("dia,interno,placa,viajes").gte("dia", desde).lte("dia", hasta).order("dia").order("interno");
    });
    var porPlaca = {}, viajes = {}, publicado = {};
    filas.forEach(function (f) {
      if (f.interno === "PRUEBA") return;
      var interno = textoCelda(f.interno);
      viajes[f.dia + "|" + interno] = n(f.viajes);
      publicado[f.dia] = true;
      if (!f.placa) return;
      var p = textoCelda(f.placa).toUpperCase();
      (porPlaca[p] = porPlaca[p] || []).push({ dia: f.dia, interno: interno });
    });
    return {
      bus: function (placa, dia) {
        var mejor = null, lejos = Infinity;
        (porPlaca[placa] || []).forEach(function (x) {
          var d = Math.abs(diasEntre(x.dia, dia));
          if (d < lejos) { lejos = d; mejor = x.interno; }
        });
        return mejor;
      },
      // null: el bus no está en Sonar ese día (o el día todavía no se ha publicado)
      viajes: function (interno, dia) { var k = dia + "|" + interno; return k in viajes ? viajes[k] : null; },
      publicado: function (dia) { return !!publicado[dia]; },
    };
  }

  async function cargarMetro(lista) {
    if (!window.XLSX) return aviso("No cargó la herramienta del Excel. Revise el internet y recargue.", "mal");
    var boton = $("movMifare");
    boton.disabled = true;
    boton.textContent = "Leyendo los archivos…";
    try {
      var r = await leerArchivosMetro(lista);
      var porDia = {}, errores = r.errores.slice();
      r.leidos.sort(function (a, b) { return a.archivo.localeCompare(b.archivo); }).forEach(function (x) {
        if (porDia[x.dia]) errores.push(x.archivo + ": el " + fechaCorta(x.dia) + " ya viene en " + porDia[x.dia].archivo + " (se deja ese)");
        else porDia[x.dia] = x;
      });
      var dias = Object.keys(porDia).sort();
      if (!dias.length) {
        abrirHoja("Cargar el Metro", '<p class="error">No se pudo leer ningún archivo.</p><ul>' +
          errores.map(function (e) { return "<li>" + esc(e) + "</li>"; }).join("") + "</ul>" +
          '<div class="acciones"><button class="btn" type="button" data-cerrar-hoja>Cerrar</button></div>');
        return;
      }
      var res = await Promise.all([
        sonarDeLosDias(dias),
        traerTodo(function () {
          return client.from("movilidad_externos").select("dia,interno").eq("fuente", "metro").in("dia", dias).order("dia").order("interno");
        }),
      ]);
      var sonar = res[0], yaHabia = {};
      res[1].forEach(function (a) { (yaHabia[a.dia] = yaHabia[a.dia] || []).push(a.interno); });
      var filas = [], resumen = [];
      dias.forEach(function (dia) {
        var x = porDia[dia], buses = {}, sinBus = [], usos = 0;
        if (x.plantilla) {
          Object.keys(x.porBus).forEach(function (interno) {
            buses[interno] = { cantidad: x.porBus[interno], valor: 0, tipos: {}, placas: [] };
            usos += x.porBus[interno];
          });
        } else {
          Object.keys(x.por).forEach(function (placa) {
            var p = x.por[placa], interno = sonar.bus(placa, dia);
            if (!interno) { sinBus.push(placa + " (" + p.cantidad + ")"); return; }
            var b = buses[interno] || (buses[interno] = { cantidad: 0, valor: 0, tipos: {}, placas: [] });
            b.cantidad += p.cantidad;
            b.valor += p.valor;
            b.placas.push(placa);
            Object.keys(p.tipos).forEach(function (t) { b.tipos[t] = (b.tipos[t] || 0) + p.tipos[t]; });
            usos += p.cantidad;
          });
        }
        // Lo que no cuadra con Sonar ese día (solo si el día ya está publicado): se avisa, pero se carga.
        var noEsta = [], sinViajes = [];
        if (sonar.publicado(dia)) {
          Object.keys(buses).sort(compararInternos).forEach(function (interno) {
            var v = sonar.viajes(interno, dia);
            if (v == null) noEsta.push(interno + " (" + buses[interno].cantidad + ")");
            else if (!v && buses[interno].cantidad > 0) sinViajes.push(interno + " (" + buses[interno].cantidad + ")");
          });
        }
        Object.keys(buses).forEach(function (interno) {
          var b = buses[interno];
          filas.push({ dia: dia, interno: interno, fuente: "metro", cantidad: b.cantidad, archivo: x.archivo,
            detalle: x.plantilla ? { origen: "plantilla metro" } : { placa: b.placas.join(", "), valor: b.valor, tipos: b.tipos, usos_de: x.rango } });
        });
        (yaHabia[dia] || []).forEach(function (interno) {
          if (!buses[interno]) filas.push({ dia: dia, interno: interno, fuente: "metro", cantidad: 0, archivo: x.archivo,
            detalle: { nota: "No sale en este archivo" } });
        });
        resumen.push({ dia: dia, archivo: x.archivo, rango: x.rango, usos: usos, buses: Object.keys(buses).length, sinBus: sinBus,
          noEsta: noEsta, sinViajes: sinViajes, reemplaza: !!(yaHabia[dia] || []).length });
      });
      abrirHoja("Cargar el Metro",
        '<p class="nota">Cada renglón va al bus y al día que dice la plantilla (fecha, vehiculo, total), y se resta de los Ingresos ' +
          "totales y del Total salidas de ese bus. Los buses que trabajaron ese día y no salen quedan con Metro 0. Si el día ya " +
          'tenía Metro, lo nuevo lo reemplaza. Los archivos del Mifare van al día de su nombre (el "01-10" es el 1 de octubre) ' +
          "y la placa se pasa a bus con las placas de Sonar.</p>" +
        '<div class="tabla-caja"><table><thead><tr><th>Día</th><th>Archivo</th><th class="n">Usos</th><th class="n">Buses</th><th></th></tr></thead><tbody>' +
        resumen.map(function (s) {
          return "<tr><td><strong>" + esc(fechaCorta(s.dia)) + '</strong><span class="menor">' + esc(diaSemana(s.dia)) + "</span></td><td>" +
            esc(s.archivo) + '<span class="menor">' + esc(s.rango) + '</span></td><td class="n">' + miles(s.usos) + '</td><td class="n">' + s.buses +
            "</td><td>" + (s.reemplaza ? chip("revisa", "Reemplaza lo cargado") : "") +
            (s.sinBus.length ? chip("mal", "Placas sin bus en Sonar: " + s.sinBus.join(", ")) : "") +
            (s.noEsta.length ? chip("mal", "No están en Sonar ese día: " + s.noEsta.join(", ")) : "") +
            (s.sinViajes.length ? chip("revisa", "Con Metro y sin viajes ese día: " + s.sinViajes.join(", ")) : "") + "</td></tr>";
        }).join("") + "</tbody></table></div>" +
        (errores.length ? '<p class="error">No se cargan:</p><ul>' + errores.map(function (e) { return "<li>" + esc(e) + "</li>"; }).join("") + "</ul>" : "") +
        '<p id="mifareError" class="error" hidden></p>' +
        '<div class="acciones"><button class="btn btn-primario" type="button" id="mifareGuardar">Guardar ' + dias.length +
          (dias.length === 1 ? " día" : " días") + "</button>" +
        '<button class="btn" type="button" data-cerrar-hoja>Cancelar</button></div>',
        function (caja) {
          caja.querySelector("#mifareGuardar").addEventListener("click", async function () {
            var b = this;
            b.disabled = true;
            b.textContent = "Guardando…";
            try {
              for (var i = 0; i < filas.length; i += 500) {
                var r2 = await conTiempo(client.from("movilidad_externos").upsert(filas.slice(i, i + 500), { onConflict: "dia,interno,fuente" }));
                if (r2.error) throw r2.error;
              }
              cerrarHoja();
              aviso("Metro cargado: " + dias.length + (dias.length === 1 ? " día, " : " días, ") +
                miles(resumen.reduce(function (s, x) { return s + x.usos; }, 0)) + " usos.");
              var m = state.mov;
              if (m.desde && dias.some(function (d) { return d >= m.desde && d <= m.hasta; })) cargarMovilidad();
            } catch (err) {
              $("mifareError").textContent = "No se guardó: " + textoError(err);
              $("mifareError").hidden = false;
              b.disabled = false;
              b.textContent = "Guardar otra vez";
            }
          });
        });
    } catch (err) {
      aviso("No se pudieron leer los archivos del Metro: " + textoError(err), "mal");
    } finally {
      boton.disabled = false;
      boton.textContent = "Cargar Metro";
    }
  }

  function abrirAjusteMov(interno, dia) {
    var m = state.mov;
    var r = (m.filas || []).filter(function (f) { return f.dia === dia && f.interno === interno; })[0];
    if (!r) return;
    var puede = state.revisor && m.tablas;
    var lista = r.ajustes.length ? '<ul class="lista-ajustes">' + r.ajustes.map(function (a) {
      return "<li" + (a.anulado_en ? ' class="anulado"' : "") + "><strong>" + a.cantidad + " · " + esc(a.motivo) + "</strong>" +
        (a.nota ? " · " + esc(a.nota) : "") + '<span class="menor">' + esc(a.escrita_por_correo || "") + " · " + esc(momento(a.escrita_en)) + "</span>" +
        (a.anulado_en ? '<span class="menor">Anulado por ' + esc(a.anulado_por_correo || "") + " el " + esc(momento(a.anulado_en)) + ": " + esc(a.anulado_motivo || "") + "</span>"
          : puede ? '<button class="btn btn-chico" type="button" data-mov-anular="' + esc(a.id) + '">Anular</button>' : "") + "</li>";
    }).join("") + "</ul>" : '<p class="nota">' + (r.trasbordos.length || r.personal ? "No tiene ajustes escritos por los despachadores." : "Este bus no tiene ajustes este día.") + "</p>";
    if (r.trasbordos.length) {
      lista += '<h3 class="sub-hoja">Trasbordos que reportó el conductor</h3><ul class="lista-ajustes">' + r.trasbordos.map(function (x) {
        return "<li" + (x.anulado_en ? ' class="anulado"' : "") + "><strong>" + x.cantidad + " · Trasbordo del " + esc(x.interno_origen) + "</strong>" +
          " · novedad N° " + esc(x.numero) + '<span class="menor">' + esc(capitalizar(x.nombre_conductor || "")) + " · " + esc(momento(x.ocurrio_en)) + "</span>" +
          (x.anulado_en ? '<span class="menor">Anulado por ' + esc(x.anulado_por_correo || "") + " el " + esc(momento(x.anulado_en)) + ": " + esc(x.anulado_motivo || "") + "</span>"
            : '<a class="btn btn-chico" href="#/novedades/' + esc(x.dia) + "/" + esc(x.dia) + '" data-cerrar-hoja>Ver la novedad</a>') + "</li>";
      }).join("") + "</ul>";
    }
    if (r.personal) {
      lista += '<h3 class="sub-hoja">Personal de la empresa que leyó el código del bus</h3><ul class="lista-ajustes">' + r.personalViajes.map(function (x) {
        return "<li><strong>" + x.cuantos + " · " + (x.sinDespacho ? "Viaje sin despacho" : "Viaje " + esc(x.viaje)) + "</strong>" +
          '<span class="menor">' + esc(x.detalle) + "</span></li>";
      }).join("") + "</ul>";
    }
    abrirHoja("Ajustes del " + interno + " · " + fechaCorta(dia),
      '<p class="nota">Personas que el sensor contó y no son pasajeros. Se restan de los ingresos y de las salidas. ' +
        "Ahora: Sonar " + numMov(r.sonar) + " · Ingresos " + numMov(r.ingresos) + (r.gestores ? " · " + r.gestores + " gestor(es) ya restados" : "") + ".</p>" +
      lista +
      (puede ? '<form id="formAjusteMov" class="form-ajuste" novalidate>' +
        '<label class="campo"><span>Cuántas personas</span><input id="ajusteCantidad" type="number" min="1" max="99" step="1" inputmode="numeric" required></label>' +
        '<label class="campo"><span>Motivo</span><select id="ajusteMotivo">' +
          MOV_MOTIVOS.map(function (x) { return "<option>" + x + "</option>"; }).join("") + "</select></label>" +
        '<label class="campo"><span>Nota (obligatoria si es Otro)</span><input id="ajusteNota" maxlength="300" autocomplete="off"></label>' +
        '<p id="ajusteError" class="error" hidden></p>' +
        '<div class="acciones"><button class="btn btn-primario" type="submit" id="ajusteGuardar">Guardar el ajuste</button>' +
        '<button class="btn" type="button" data-cerrar-hoja>Cerrar</button></div></form>'
        : '<p class="nota">' + (m.tablas ? "Solo los despachadores (tarjeta_revisores) escriben ajustes." : "Falta correr movilidad.sql en Supabase.") + "</p>"),
      function (caja) {
        var form = caja.querySelector("#formAjusteMov");
        if (!form) return;
        form.addEventListener("submit", async function (ev) {
          ev.preventDefault();
          var cantidad = Number($("ajusteCantidad").value);
          var motivo = $("ajusteMotivo").value;
          var nota = $("ajusteNota").value.trim();
          var error = $("ajusteError");
          error.hidden = true;
          if (!(cantidad >= 1 && cantidad <= 99 && Math.floor(cantidad) === cantidad)) {
            error.textContent = "Escriba cuántas personas, de 1 a 99.";
            error.hidden = false;
            return;
          }
          if (motivo === "Otro" && !nota) {
            error.textContent = "Escriba en la nota quién era.";
            error.hidden = false;
            return;
          }
          $("ajusteGuardar").disabled = true;
          try {
            var res = await conTiempo(client.from("movilidad_ajustes").insert({ dia: dia, interno: interno, cantidad: cantidad, motivo: motivo, nota: nota || null }));
            if (res.error) throw res.error;
            cerrarHoja();
            aviso("Ajuste guardado: " + cantidad + " " + motivo + " en el " + interno + ".");
            recargarAjustesMov();
          } catch (err) {
            error.textContent = textoError(err);
            error.hidden = false;
            $("ajusteGuardar").disabled = false;
          }
        });
      });
  }

  function abrirAnularAjuste(id) {
    var a = ((state.mov.datos || {}).ajustes || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    abrirHoja("Anular el ajuste",
      "<p><strong>" + a.cantidad + " · " + esc(a.motivo) + "</strong> en el " + esc(a.interno) + " el " + esc(fechaCorta(a.dia)) + "</p>" +
      '<p class="nota">El ajuste no se borra: queda anulado, con quién, cuándo y por qué, y deja de restarse.</p>' +
      '<form id="formAnularAjuste" novalidate><label class="campo"><span>Por qué</span><textarea id="anularMotivo" maxlength="300"></textarea></label>' +
      '<p id="anularError" class="error" hidden></p>' +
      '<div class="acciones"><button class="btn btn-peligro" type="submit" id="anularGuardar">Anular</button>' +
      '<button class="btn" type="button" data-cerrar-hoja>Cancelar</button></div></form>',
      function (caja) {
        caja.querySelector("#formAnularAjuste").addEventListener("submit", async function (ev) {
          ev.preventDefault();
          var motivo = $("anularMotivo").value.trim();
          if (!motivo) {
            $("anularError").textContent = "Escriba por qué.";
            $("anularError").hidden = false;
            return;
          }
          $("anularGuardar").disabled = true;
          try {
            var res = await conTiempo(client.rpc("movilidad_anular_ajuste", { p_id: a.id, p_motivo: motivo }));
            if (res.error) throw res.error;
            cerrarHoja();
            aviso("Ajuste anulado.");
            recargarAjustesMov();
          } catch (err) {
            $("anularError").textContent = textoError(err);
            $("anularError").hidden = false;
            $("anularGuardar").disabled = false;
          }
        });
      });
  }

  // El día como fecha de Excel: medianoche UTC, que ExcelJS escribe como el número del día, sin correrlo.
  function fechaExcel(dia) {
    var p = dia.split("-").map(Number);
    return new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  }

  function baseNumero(base) {
    var x = /(\d+)/.exec(base || "");
    return x ? Number(x[1]) : base ? "SIN BASE" : "";
  }

  function vehiculoMov(interno) { return MOV_SIN_ESPACIO.indexOf(interno) >= 0 ? interno : interno + " "; }

  // La hoja Base de datos como la de Movilidad 2026: los mismos anchos, los colores del encabezado (los del tema de
  // ese Excel, ya calculados), la letra, los bordes, el filtro y la Dif en rojo cuando pasa de 30 o de 50.
  var MOV_ANCHOS = [10.89, 18.44, 13, 11.66, 12.11, 12.89, 5.11, 6.33, 11.33, 7.89, 6.44, 10.89, 7.33, 7.66, 10, 8, 15.55,
    13.55, 10.89, 40.44, 8, 18.33, 12.44, 8.44, 28.89];
  var MOV_RELLENO = { 5: "FFFFFF", 10: "FFFFFF", 11: "FFFFFF", 12: "FFFFFF", 13: "FFFFFF", 15: "83CBEB", 16: "FFFF00", 17: "B4E5A2",
    18: "D86ECC" };   // columna (A = 1): color
  var BORDE_FINO = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } };

  function hojaBaseDeDatos(libro, filas) {
    var ws = libro.addWorksheet("Base de datos", { views: [{ state: "frozen", ySplit: 1, zoomScale: 115 }] });
    MOV_ANCHOS.forEach(function (a, i) { ws.getColumn(i + 1).width = a; });
    var cab = ws.addRow(MOV_COLUMNAS);
    for (var i = 1; i <= MOV_COLUMNAS.length; i++) {
      var c = cab.getCell(i);
      c.font = { name: "Calibri", size: i === 20 ? 10 : 11, bold: i <= 20, color: { argb: "FF000000" } };
      c.alignment = { horizontal: i === 20 ? "left" : "center", vertical: i <= 9 ? "top" : i === 13 ? "middle" : undefined, wrapText: true };
      c.border = BORDE_FINO;
      if (MOV_RELLENO[i]) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + MOV_RELLENO[i] } };
    }
    // Las fórmulas son la regla: si en el Excel cambian un ajuste o los viajes, se recalcula todo el renglón.
    filas.forEach(function (r) {
      var k = ws.rowCount + 1;
      var f = new Date(r.dia + "T12:00:00Z");
      var fila = ws.addRow([
        vehiculoMov(r.interno),
        formula("U" + k + "-R" + k + "-Q" + k + "-2*V" + k + "-N" + k, r.ingresos),   // Ingresos = Sonar - Desc>20 - Metro - 2 x Viajes - Ajustes
        null,
        r.salidasP1,
        r.salidasP2,
        formula("D" + k + "+E" + k + "-Q" + k + "-2*V" + k + "-N" + k, r.salidas),   // Total salidas = P1 + P2 - Metro - 2 x Viajes - Ajustes
        formula("B" + k + "-F" + k, r.dif),                                // Dif = Ingresos - Total salidas
        MOV_RUTA,
        fechaExcel(r.dia),
        MESES[f.getUTCMonth()],
        f.getUTCFullYear(),
        DIAS_SEMANA[f.getUTCDay()],
        baseNumero(r.base),
        r.ajuste,
        r.sinRuta,
        null,
        r.metro,
        r.descuento,
        null,
        r.observaciones || "",
        r.sonar,
        r.viajesReal,
        "",
        null,
        r.faltante ? "Vehículo faltante" : "",
      ]);
      for (var j = 1; j <= MOV_COLUMNAS.length; j++) {
        var x = fila.getCell(j);
        x.font = { name: j === 6 || j === 7 ? "Calibri" : "Aptos Narrow", size: 11 };
        x.alignment = { horizontal: j === 20 ? "left" : "center" };
        x.border = BORDE_FINO;
      }
      fila.getCell(9).numFmt = "mm-dd-yy";
    });
    ws.autoFilter = "A1:Y" + Math.max(2, ws.rowCount);
    ws.addConditionalFormatting({
      ref: "G2:G1048576",
      rules: [50, 30].map(function (tope, i) {
        return { type: "cellIs", operator: "greaterThan", formulae: [String(tope)], priority: i + 1,
          style: { font: { color: { argb: "FF9C0006" } }, fill: { type: "pattern", pattern: "solid", bgColor: { argb: "FFFFC7CE" } } } };
      }),
    });
  }

  // El resumen por día sale de la Base de datos con fórmulas (SUMAR.SI.CONJUNTO): si la cambian, también cambia.
  function hojaResumenMovilidad(libro, filas) {
    var cols = [["Buses", null], ["Viajes realizados", "V"], ["Sonar ", "U"], ["Sin ruta", "O"], ["Descuento>20", "R"],
      ["Ajustes", "N"], ["Ingresos totales", "B"], ["Salidas P1", "D"], ["Total salidas", "F"], ["Dif", "G"], ["Pasajeros metro", "Q"]];
    var R = hojaVaV(libro, "Resumen por día", ["Fecha", "Día"].concat(cols.map(function (c) { return c[0].trim(); })));
    var BD = "'Base de datos'!";
    var dias = resumenMovilidadPorDia(filas);
    var primera = 2;
    dias.forEach(function (d) {
      var k = R.ultima + 1;
      var valores = { "Buses": d.buses, "V": d.viajesReal, "U": d.sonar, "O": d.sinRuta, "R": d.descuento, "N": d.ajuste, "B": d.ingresos,
        "D": d.salidasP1, "F": d.salidas, "G": d.dif, "Q": d.metro };
      R.poner([fechaExcel(d.dia), diaSemana(d.dia)].concat(cols.map(function (c) {
        return c[1] ? formula("SUMIFS(" + BD + "$" + c[1] + ":$" + c[1] + "," + BD + "$I:$I,$A" + k + ")", n(valores[c[1]]))
          : formula("COUNTIFS(" + BD + "$I:$I,$A" + k + ")", valores.Buses);
      })));
      R.ws.getRow(k).getCell(1).numFmt = "dd/mm/yyyy";
    });
    var ultima = R.ultima;
    if (dias.length) {
      var t = resumenMovilidadPorDia(filas.map(function (r) { return Object.assign({}, r, { dia: "todo" }); }))[0];
      var totales = { "Buses": t.buses, "V": t.viajesReal, "U": t.sonar, "O": t.sinRuta, "R": t.descuento, "N": t.ajuste, "B": t.ingresos,
        "D": t.salidasP1, "F": t.salidas, "G": t.dif, "Q": t.metro };
      R.poner(["Total", null].concat(cols.map(function (c, i) {
        var letra = String.fromCharCode(67 + i);       // las columnas del resumen: C, D, E...
        return formula("SUM(" + letra + primera + ":" + letra + ultima + ")", n(totales[c[1] || "Buses"]));
      })), COLOR_VAV.azul, true);
    }
    R.cerrar();
    R.ws.getColumn(1).width = 12;
  }

  async function excelMovilidad() {
    var m = state.mov;
    if (!m.filas || !m.filas.length || m.armandoExcel) return;
    var boton = $("movExcel");
    m.armandoExcel = true;
    boton.disabled = true;
    boton.textContent = "Armando el Excel…";
    var listo = empezarCarga("Armando el Excel de la movilidad…");
    try {
      var ExcelJS = await cargarExcelJS();
      var libro = new ExcelJS.Workbook();
      libro.creator = "Portal de Control · Combuses";
      libro.calcProperties.fullCalcOnLoad = true;
      hojaBaseDeDatos(libro, m.filas);
      hojaResumenMovilidad(libro, m.filas);
      // Los despachos no realizados: se revisan con el GPS de los cancelados al descargar (una vez por rango)
      if (!m.noRealizadosPromesa) m.noRealizadosPromesa = traerNoRealizados(m.desde, m.hasta);
      var nr = await m.noRealizadosPromesa.catch(function () { m.noRealizadosPromesa = null; return null; });
      var NR = hojaVaV(libro, "Despachos no realizados", ["Día", "Bus", "Viaje", "Despacho", "Itinerario", "Sentido",
        "Km que anduvo", "Km normal de la ruta", "Minutos", "Subieron", "Bajaron", "Resultado"]);
      if (!nr) NR.poner(["No se pudo revisar con el GPS"]);
      else if (!nr.lista.length && !nr.sinGps.length) NR.poner(["Ninguno entre esas fechas"]);
      else nr.lista.concat(nr.sinGps).forEach(function (d) {
        NR.poner([d.dia, d.interno, d.viaje, hora(d.despacho_en), d.itinerario, SENTIDO_TEXTO[d.sentido],
          d.km == null ? null : Math.round(d.km * 10) / 10, d.kmNormal, d.minutos, d.subidas, d.bajadas,
          d.km == null ? "Cancelado sin GPS: no se sabe" : "No realizado"]);
      });
      NR.cerrar();
      // y la tabla de buses por días (cuántos no se hicieron cada día; ↑ sube al aeropuerto, ↓ baja)
      if (nr && nr.lista.length) {
        var diasNR = {}, busesNR = {};
        nr.lista.forEach(function (d) {
          diasNR[d.dia] = true;
          var b = busesNR[d.interno] = busesNR[d.interno] || {};
          b[d.dia] = (b[d.dia] || 0) + 1;
        });
        var ld = Object.keys(diasNR).sort(), lb = Object.keys(busesNR).sort(compararInternos);
        var MX = hojaVaV(libro, "No realizados por bus y día", ["Bus"].concat(ld.map(fechaMov), ["Total", "Suben al aeropuerto", "Bajan del aeropuerto"]));
        lb.forEach(function (b) {
          var suyos = nr.lista.filter(function (d) { return d.interno === b; });
          MX.poner([b].concat(ld.map(function (k) { return busesNR[b][k] || null; }), [suyos.length,
            suyos.filter(function (d) { return d.sentido === "subida"; }).length, suyos.filter(function (d) { return d.sentido === "bajada"; }).length]));
        });
        MX.poner(["Total"].concat(ld.map(function (k) { return nr.lista.filter(function (d) { return d.dia === k; }).length; }), [nr.lista.length,
          nr.lista.filter(function (d) { return d.sentido === "subida"; }).length, nr.lista.filter(function (d) { return d.sentido === "bajada"; }).length]),
          COLOR_VAV.azul, true);
        MX.cerrar();
      }
      var A = hojaVaV(libro, "Ajustes", ["Día", "Bus", "Cantidad", "Motivo", "Nota", "Escribió", "Cuándo", "Anulado"]);
      var ajustes = m.datos.ajustes || [];
      var trasbordos = m.datos.novedades || [];
      var conPersonal = (m.filas || []).filter(function (r) { return r.personal; });
      if (!ajustes.length && !trasbordos.length && !conPersonal.length) A.poner(["Ninguno entre esas fechas"]);
      ajustes.forEach(function (a) {
        A.poner([a.dia, a.interno, a.cantidad, a.motivo, a.nota || "", a.escrita_por_correo || "", momento(a.escrita_en),
          a.anulado_en ? (a.anulado_motivo || "") + " (" + (a.anulado_por_correo || "") + ", " + momento(a.anulado_en) + ")" : ""]);
      });
      trasbordos.forEach(function (x) {
        A.poner([x.dia, x.interno, x.cantidad, "Trasbordo", "Del " + x.interno_origen + " · novedad N° " + x.numero,
          capitalizar(x.nombre_conductor || "") + " (conductor)", momento(x.ocurrio_en),
          x.anulado_en ? (x.anulado_motivo || "") + " (" + (x.anulado_por_correo || "") + ", " + momento(x.anulado_en) + ")" : ""]);
      });
      conPersonal.forEach(function (r) {
        r.personalViajes.forEach(function (x) {
          A.poner([r.dia, r.interno, x.cuantos, "Personal de la empresa", (x.sinDespacho ? "Viaje sin despacho" : "Viaje " + x.viaje) + ": " + x.detalle,
            "Leyó el código del bus", "", ""]);
        });
      });
      A.cerrar();
      var N = libro.addWorksheet("Notas");
      var sinMetro = diasSinMetro(resumenMovilidadPorDia(m.filas)).faltan;
      if (sinMetro.length) {
        N.addRow(["OJO: " + (sinMetro.length === 1 ? "este día todavía no tiene" : "estos " + sinMetro.length + " días todavía no tienen") +
          " el Metro (cívica) cargado, y sus Ingresos totales y Total salidas salen sin restarlo: " + sinMetro.map(diaMetro).join(", ") + "."]);
        N.getRow(1).font = { bold: true, color: { argb: "FFB42318" } };
      }
      [
        "Movilidad de la ruta " + MOV_RUTA + " sacada del Portal de Control, del " + m.desde + " al " + m.hasta +
          ": un renglón por bus y día, como la hoja Base de datos de Movilidad 2026 (las mismas 25 columnas, en el mismo orden).",
        "Con la regla de la plantilla 700control, más el Metro y 2 por viaje. Van con fórmula, y se recalculan si cambia un número del renglón:",
        "   Ingresos totales (B) = Sonar (U) - Descuento>20 (R) - Pasajeros metro (Q) - 2 x Viajes realizados (V) - Ajustes (N)",
        "   Total salidas (F) = Salidas P1 (D) + Salidas P2 (E) - Pasajeros metro (Q) - 2 x Viajes realizados (V) - Ajustes (N)",
        "   Dif (G) = Ingresos totales (B) - Total salidas (F)",
        "Sonar: todo lo que contó la puerta entrando en el día, en los viajes y fuera del viaje a viaje.",
        "Sin ruta: lo que entró fuera del viaje a viaje (en la ruta sin viaje, y en el patio o el taller). Ya va dentro de Sonar y de los ingresos: la columna solo lo muestra.",
        "Salidas P1: lo que contó bajando en los viajes más lo que bajó fuera de ellos. Salidas P2 va en 0: el sensor no separa las puertas.",
        "Descuento>20 va en 0: sin tope por viaje.",
        "Ajustes: los que escribieron los despachadores en Control (taller, administrativo, despachador...), más los gestores que subieron con su código, lo que control corrigió en un viaje, los trasbordos que reportó el conductor del bus que recibió los pasajeros (novedades de la app) y el personal de la empresa que leyó el código del bus (gestoras, auxiliares...). La hoja Ajustes los trae uno por uno.",
        "Viajes realizados: los viajes con despacho; cada uno resta 2. Los sin despacho Sonar los pone como \"sin ruta\": su gente suma en Sonar, pero no restan.",
        "Pasajeros metro: los usos de la tarjeta Mifare (cívica) de ese bus, de la plantilla metro (fecha, vehiculo, total) o de los archivos de la liquidación. Cada archivo del Mifare va al día de su nombre, como en la plantilla (el \"01-10\" es el 1 de octubre), y la placa se pasa a bus con las placas de Sonar. Se restan de los ingresos y de las salidas; si el día no tiene Metro cargado, va vacío y no resta.",
        "El bus va como texto y con un espacio al final (\"703 \"), menos el 710 y el 756, igual que en Movilidad 2026.",
        "La hoja Resumen por día suma la Base de datos con fórmulas.",
        "Despachos no realizados: Sonar los canceló y el GPS muestra que el bus anduvo menos de la mitad de lo normal de esa ruta. Sube o baja dice si iba para el aeropuerto o venía de él. Siguen contando en Viajes realizados. Los cancelados sin recorrido GPS van al final: de esos no se sabe.",
      ].forEach(function (t) { N.addRow([t]); });
      N.getColumn(1).width = 140;
      var datos = await libro.xlsx.writeBuffer();
      descargar(new Blob([datos], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
        "movilidad_" + MOV_RUTA + "_" + m.desde + "_a_" + m.hasta + ".xlsx");
    } catch (err) {
      aviso("No se pudo armar el Excel: " + textoError(err), "mal");
    } finally {
      listo();
      m.armandoExcel = false;
      boton.textContent = "Descargar Excel";
      boton.disabled = !(m.filas && m.filas.length);
    }
  }

  // ---------------------------------------------------------------- Excel e imprimir
  function filaExcel(f) {
    var rp = repartoDeViaje(f);
    return {
      "Día": f.dia, "Bus": f.interno, "Placa": f.placa || "", "Base": f.base || "",
      "Viaje": f.sin_despacho ? "SIN DESPACHO" : f.viaje,
      "Salió": hora(f.hora_salida), "Llegó": f.estado_calculo === "en_curso" ? "en camino" : hora(f.llego_en),
      "Ruta": f.ruta || (f.itinerario_estimado ? f.itinerario_estimado + " (estimada)" : ""), "Itinerario": nombreRuta(f),
      "De dónde salió el viaje": f.sin_despacho ? "viaje a viaje (sin despacho)" : "despacho de Sonar",
      "Punto de salida": f.punto_salida || "", "Punto de llegada": f.punto_llegada || "", "Conductor": f.conductor || "",
      "Pasajeros sensor": n(f.pasajeros_sensor), "Subidas sensor": n(f.subidas),
      "Gestores (no cuentan)": n(f.gestores),
      "Pasajeros conductor": f.pasajeros_conductor == null ? "" : n(f.pasajeros_conductor),
      "Diferencia pasajeros": f.diferencia_con_sensor == null ? "" : n(f.diferencia_con_sensor),
      "Pasaje": f.tarifa == null ? "" : n(f.tarifa),
      "$ sensor": f.plata_sensor == null ? "" : n(f.plata_sensor),
      "$ conductor": f.plata_conductor == null ? "" : n(f.plata_conductor),
      "Diferencia $": f.diferencia_plata == null ? "" : n(f.diferencia_plata),
      "$ tiquetes": rp && rp.tiquetes != null && rp.tarifa != null ? plataDe(rp, rp.tiquetes) : "",
      "$ cívica": rp && rp.civicas != null && rp.tarifa != null ? plataDe(rp, rp.civicas) : "",
      "$ efectivo": rp && rp.efectivo != null && rp.tarifa != null ? plataDe(rp, rp.efectivo) : "",
      "$ cívica o efectivo (sin separar)": rp && rp.sinTiquete != null && rp.tarifa != null ? plataDe(rp, rp.sinTiquete) : "",
      "Cuenta del conductor": cuentaMal(rp),
      "Cívica (lectura)": f.civica_lectura == null ? "" : n(f.civica_lectura),
      "Cívicas": f.civicas == null ? "" : n(f.civicas),
      "Estado cívica": (ESTADO_CIVICA[f.estado_civica] || ["", f.estado_civica || ""])[1],
      "Tiquetes": f.tiquetes_escaneados == null ? "" : n(f.tiquetes_escaneados),
      "Control": f.control || "",
      "Observaciones": [f.observaciones, f.personal_detalle ? "Personal de la empresa (no se cobra): " + f.personal_detalle : ""]
        .concat(novedadesDelViaje(f.clave).map(function (x) { return "Novedad " + textoNovedadCorta(x); }))
        .filter(Boolean).join(" · "),
      "Personal de la empresa (no se cobra)": n(f.personal),
      "Corregido": [f.lectura_corregida && "cívica", f.pasajeros_conductor_corregidos && "pasajeros", f.tiquetes_corregidos && "tiquetes"].filter(Boolean).join(", "),
      "Estado": f.estado_calculo === "en_curso" ? "en camino" : f.estado_calculo === "definitivo" ? "definitivo" : "provisional",
      "Número de despacho": f.sin_despacho ? "" : f.clave,
    };
  }

  function hojaDe(filas, anchos) {
    var hoja = XLSX.utils.json_to_sheet(filas);
    if (filas.length) {
      hoja["!cols"] = Object.keys(filas[0]).map(function (k) { return { wch: (anchos && anchos[k]) || Math.max(10, Math.min(36, k.length + 2)) }; });
    }
    return hoja;
  }

  function excelBus() {
    if (!window.XLSX) return aviso("No cargó la herramienta del Excel. Revise el internet y recargue.", "mal");
    var b = state.bus;
    var libro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(libro, hojaDe(b.filas.map(filaExcel), { Conductor: 34, Itinerario: 34 }), "Tarjeta");
    var paradas = [];
    b.filas.forEach(function (f) {
      ((b.extra[f.clave] || {}).detalle || []).forEach(function (p) {
        paradas.push({ "Viaje": f.sin_despacho ? "SIN DESPACHO" : f.viaje, "Salió": hora(f.hora_salida), "Hora": hora(p.hora),
          "Suben": n(p.suben), "Bajan": n(p.bajan), "Dónde": p.donde || "", "Bloqueos": p.tapado ? "sí" : "",
          "Latitud": p.lat, "Longitud": p.lon });
      });
    });
    if (paradas.length) XLSX.utils.book_append_sheet(libro, hojaDe(paradas, { "Dónde": 40 }), "Puerta por puerta");
    XLSX.writeFile(libro, "tarjeta_bus_" + b.interno + "_" + b.fecha + ".xlsx");
  }

  // ---------------------------------------------------------------- Excel del viaje a viaje (toda la flota)
  // El mismo Excel que arma el programa de Python para los auxiliares (enturnes/viaje_a_viaje.py), con lo
  // que hay en Supabase: cada apertura de puerta y el total de cada viaje con fórmulas, el resumen por viaje
  // y el resumen por bus. Lo que el conductor escribió en "Mi tarjeta" va en TARJETA y manda sobre el
  // sensor; el auxiliar lo puede cambiar en el Excel y todo se recalcula. Aparte, en CONDUCTOR REPORTA, quedan
  // los pasajeros y los tiquetes que reportó el conductor, sin fórmula: no cambian aunque cambien la TARJETA.
  // No trae la hoja "Fuera de la ruta" ni las aperturas sin viaje: de esas Supabase solo sabe cuántas fueron.
  // Va con ExcelJS porque lleva los colores (la herramienta de los otros Excel no los escribe); se carga al
  // tocar el botón, como el mapa.
  var EXCELJS = "https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js";
  var cargaExcelJS = null;
  var TOPE = 19;   // la capacidad del bus: lo que el sensor cuente de más en un viaje es error (igual al programa)
  var COLOR_VAV = { verde: "C6EFCE", ambar: "FFEB9C", rojo: "FFC7CE", azul: "DDEBF7", titulo: "1F4E78" };

  function cargarExcelJS() {
    if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
    if (!cargaExcelJS) {
      cargaExcelJS = new Promise(function (si, no) {
        var js = document.createElement("script");
        js.src = EXCELJS;
        js.onload = function () { if (window.ExcelJS) si(window.ExcelJS); else no(new Error("No cargó la herramienta del Excel")); };
        js.onerror = function () { cargaExcelJS = null; no(new Error("No cargó la herramienta del Excel. Revise el internet.")); };
        document.head.appendChild(js);
      });
    }
    return cargaExcelJS;
  }

  // La hora de Colombia (UTC-5, sin horario de verano) como la escribe el programa: "2026-10-14" y "19:38:22".
  function enColombia(iso) {
    var ms = Date.parse(iso || "");
    return isNaN(ms) ? "" : new Date(ms - 5 * HORA_MS).toISOString();
  }
  function fechaVaV(iso) { return enColombia(iso).slice(0, 10); }
  function horaVaV(iso) { return enColombia(iso).slice(11, 19); }

  function rellenoVaV(color) { return { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + color } }; }

  // Una hoja con el encabezado azul de los auxiliares. poner() agrega un renglón (un valor puede ser
  // { formula, result }: el resultado ya calculado, para que se vea aunque el programa no recalcule) y
  // devuelve su número; cerrar() deja los anchos como el programa (de 9 a 46 letras).
  function hojaVaV(libro, nombre, titulos) {
    var ws = libro.addWorksheet(nombre, { views: [{ state: "frozen", ySplit: 1 }] });
    var h = { ws: ws, ultima: 1, largos: titulos.map(function (t) { return String(t).length; }) };
    var cab = ws.addRow(titulos);
    for (var i = 1; i <= titulos.length; i++) {
      var c = cab.getCell(i);
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = rellenoVaV(COLOR_VAV.titulo);
      c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    }
    h.poner = function (valores, color, negrita) {
      var fila = ws.addRow(valores);
      if (color || negrita) {
        for (var i = 1; i <= titulos.length; i++) {
          var c = fila.getCell(i);
          if (color) c.fill = rellenoVaV(color);
          if (negrita) c.font = { bold: true };
        }
      }
      if (fila.number <= 501) {
        valores.forEach(function (v, i) {
          var x = v && typeof v === "object" ? v.result : v;
          if (x != null && i < h.largos.length) h.largos[i] = Math.max(h.largos[i], String(x).length);
        });
      }
      h.ultima = fila.number;
      return fila.number;
    };
    h.pintar = function (renglon, columna, color) { ws.getRow(renglon).getCell(columna).fill = rellenoVaV(color); };
    h.cerrar = function () {
      h.largos.forEach(function (l, i) { ws.getColumn(i + 1).width = Math.min(Math.max(9, l + 2), 46); });
    };
    return h;
  }

  function formula(texto, resultado) { return { formula: texto, result: resultado }; }

  // Lo que va en la columna Itinerario, como el programa.
  function itinerarioVaV(f, x, eventos) {
    if (f.sin_despacho) {
      var suben = eventos.filter(function (e) { return n(e.suben); });
      var bajan = eventos.filter(function (e) { return n(e.bajan); });
      var desde = f.punto_salida || (suben[0] && suben[0].donde) || "?";
      var hasta = f.punto_llegada || (bajan.length && bajan[bajan.length - 1].donde) || "?";
      return "Sin despacho: se subieron en " + desde + ", se bajaron en " + hasta +
        (f.itinerario_estimado ? " (como el " + f.itinerario_estimado + ")" : "");
    }
    var texto = f.itinerario || (f.ruta ? "Ruta " + f.ruta : "Sin itinerario");
    if (f.salio_cancelado) return texto + " (lo cancelaron en Sonar pero salió con gente)";
    return texto + (x.cancelado_sonar ? " (cancelado en Sonar)" : "");
  }

  function armarViajeAViaje(libro, filas, extra, sinViajes) {
    var V = hojaVaV(libro, "Viaje a viaje", ["Vehiculo", "Viaje", "Fecha", "Hora", "Entradas", "Salidas", "Combuses",
      "No pasajeros", "TARJETA (si la escribe, manda)", "CONTEO SENSOR", "CONDUCTOR REPORTA pasajeros",
      "CONDUCTOR REPORTA tiquetes", "EVIDENCIA VIDEO", "Bloqueos", "Direccion", "Conductor", "Itinerario",
      "Gestores (no cuentan)", "Base"]);
    var viajes = [], buses = [], bus = null;
    filas.forEach(function (f) {
      if (!bus || bus.interno !== f.interno) {
        if (bus) V.poner([]);
        bus = { interno: f.interno, base: f.base || "", viajes: [] };
        buses.push(bus);
      }
      var x = extra[f.clave] || {};
      var eventos = (x.detalle || []).slice().sort(function (a, b) { return String(a.hora).localeCompare(String(b.hora)); });
      var primero = 0, ultimo = 0, entran = 0, salen = 0;
      eventos.forEach(function (e) {
        var r = V.poner([f.interno, null, fechaVaV(e.hora), horaVaV(e.hora), n(e.suben), n(e.bajan), null, null, null, null,
          null, null, null, e.tapado ? "Bloqueo" : null, e.donde || null, f.conductor || null, null, n(e.gestores) || null,
          null],
          n(e.suben) ? COLOR_VAV.verde : null);
        if (!primero) primero = r;
        ultimo = r;
        entran += n(e.suben);
        salen += n(e.bajan);
      });
      // El total del viaje. La TARJETA se puede escribir en cualquier renglón del viaje (así la anotan los
      // auxiliares); si hay un número, aunque sea 0, manda sobre el sensor. El conteo del sensor ya va sin
      // los gestores y con el tope de 19, como lo calcula el programa.
      var r = V.ultima + 1;
      var bloque = primero ? "I" + primero + ":I" + r : "I" + r;
      var gestores = n(f.gestores);
      var tarjeta = f.pasajeros_conductor == null ? null : n(f.pasajeros_conductor);
      var sensor = Math.min(Math.max(0, entran - gestores), TOPE);
      var combuses = tarjeta == null ? sensor : tarjeta;
      // Lo que reportó el conductor en el portal (vacío: no lo ha escrito).
      var reporta = f.pasajeros_conductor == null ? null : n(f.pasajeros_conductor);
      var reportaTiquetes = f.tiquetes_escaneados == null ? null : n(f.tiquetes_escaneados);
      var notas = [];
      if (f.sin_despacho) notas.push("VIAJE SIN DESPACHO: el bus llevó gente y nadie lo despachó");
      else if (n(f.recortados)) notas.push("REVISAR: el sensor pasó de " + TOPE);
      if (gestores) notas.push(gestores === 1 ? "1 gestor subió con su código: no cuenta" : gestores + " gestores subieron con su código: no cuentan");
      if (f.pasajeros != null && n(f.pasajeros) !== n(f.pasajeros_sensor)) notas.push("Control corrigió el sensor a " + n(f.pasajeros));
      if (f.estado_calculo === "en_curso") notas.push("EN CAMINO: el sensor todavía puede contar");
      var corrigio = [f.pasajeros_conductor_corregidos && "los pasajeros", f.tiquetes_corregidos && "los tiquetes"].filter(Boolean);
      if (corrigio.length) notas.push("Control corrigió " + corrigio.join(" y ") + " del conductor");
      V.poner([f.interno, f.sin_despacho ? "SIN DESPACHO" : f.viaje, fechaVaV(f.hora_salida),
        horaVaV(f.hora_salida) + " a " + (f.estado_calculo === "en_curso" ? "en camino" : horaVaV(f.llego_en)),
        primero ? formula("SUM(E" + primero + ":E" + ultimo + ")", entran) : 0,
        primero ? formula("SUM(F" + primero + ":F" + ultimo + ")", salen) : 0,
        formula("IF(COUNT(" + bloque + ")>0,SUM(" + bloque + "),J" + r + ")", combuses),
        formula("MAX(0,E" + r + "-G" + r + ")", Math.max(0, entran - combuses)),
        tarjeta,
        formula("MIN(MAX(0,E" + r + "-R" + r + ")," + TOPE + ")", sensor),
        reporta, reportaTiquetes,
        null, null, notas.join(". ") || null, f.conductor || null, itinerarioVaV(f, x, eventos), gestores || null, f.base || null],
        f.sin_despacho ? COLOR_VAV.ambar : n(f.recortados) ? COLOR_VAV.rojo : COLOR_VAV.azul, true);
      V.poner([]);
      viajes.push({ f: f, x: x, eventos: eventos, r: r, bloque: bloque, entran: entran, salen: salen, gestores: gestores,
        tarjeta: tarjeta, sensor: sensor, combuses: combuses, no: Math.max(0, entran - combuses),
        reporta: reporta, reportaTiquetes: reportaTiquetes });
      bus.viajes.push(viajes[viajes.length - 1]);
    });
    V.cerrar();
    V.ws.autoFilter = "A1:S" + Math.max(2, V.ultima);

    // ------------------------------------------------------------------ resumen por viaje
    var VV = "'Viaje a viaje'!";
    var R = hojaVaV(libro, "Resumen por viaje", ["Vehiculo", "Viaje", "Fecha", "Salio", "Cerro", "Itinerario",
      "Cancelado en Sonar", "Entradas del sensor", "Salidas", "PERSONAS MOVILIZADAS", "No pasajeros", "Alerta",
      "TARJETA (conductor)", "CONTEO SENSOR", "CONDUCTOR REPORTA pasajeros", "CONDUCTOR REPORTA tiquetes",
      "Gestores (no cuentan)", "Conductor", "Base", "Numero de despacho"]);
    viajes.forEach(function (v) {
      var f = v.f, r = v.r;
      var alerta = f.sin_despacho ? "Viaje SIN DESPACHO: nadie lo despachó"
        : n(f.recortados) ? "El sensor contó " + (v.entran - v.gestores) + ", más que la capacidad (" + TOPE + ")"
        : f.estado_calculo === "en_curso" ? "En camino: todavía puede cambiar" : "";
      v.rr = R.poner([f.interno, f.sin_despacho ? "SIN DESPACHO" : f.viaje, fechaVaV(f.hora_salida), horaVaV(f.hora_salida),
        f.estado_calculo === "en_curso" ? "en camino" : horaVaV(f.llego_en), itinerarioVaV(f, v.x, v.eventos),
        v.x.cancelado_sonar || f.salio_cancelado ? "Si" : null,
        formula(VV + "E" + r, v.entran), formula(VV + "F" + r, v.salen), formula(VV + "G" + r, v.combuses),
        formula(VV + "H" + r, v.no), alerta || null,
        formula("IF(COUNT(" + VV + v.bloque + ")>0,SUM(" + VV + v.bloque + "),\"\")", v.tarjeta == null ? "" : v.tarjeta),
        formula(VV + "J" + r, v.sensor),
        formula("IF(" + VV + "K" + r + "=\"\",\"\"," + VV + "K" + r + ")", v.reporta == null ? "" : v.reporta),
        formula("IF(" + VV + "L" + r + "=\"\",\"\"," + VV + "L" + r + ")", v.reportaTiquetes == null ? "" : v.reportaTiquetes),
        v.gestores || null, f.conductor || null, f.base || null,
        f.sin_despacho ? null : f.clave]);
      R.pintar(v.rr, 10, COLOR_VAV.verde);
      if (alerta) R.pintar(v.rr, 12, COLOR_VAV.rojo);
    });
    R.cerrar();

    // ------------------------------------------------------------------ resumen por bus
    var RV = "'Resumen por viaje'!";
    var B = hojaVaV(libro, "Resumen por bus", ["Vehiculo", "Viajes", "PERSONAS MOVILIZADAS", "Promedio por viaje",
      "No pasajeros", "Viajes SIN DESPACHO", "Personas en viajes sin despacho", "Gestores (no cuentan)", "Base"]);
    sinViajes.forEach(function (e) {
      if (!buses.some(function (b) { return b.interno === e.interno; })) buses.push({ interno: e.interno, base: e.base || "", viajes: [] });
    });
    buses.forEach(function (b) {
      b.movilizados = 0; b.no = 0; b.sd = 0; b.sdPersonas = 0; b.gestores = 0;
      b.viajes.forEach(function (v) {
        b.movilizados += v.combuses;
        b.no += v.no;
        b.gestores += v.gestores;
        if (v.f.sin_despacho) { b.sd++; b.sdPersonas += v.combuses; }
      });
    });
    buses.sort(function (a, b) { return b.movilizados - a.movilizados || compararInternos(a.interno, b.interno); });
    buses.forEach(function (b) {
      var k = B.ultima + 1, cuantos = b.viajes.length;
      if (cuantos) {
        var a = b.viajes[0].rr, z = b.viajes[cuantos - 1].rr;
        var col = function (c) { return RV + c + a + ":" + c + z; };
        B.poner([b.interno, cuantos,
          formula("SUM(" + col("J") + ")", b.movilizados),
          formula("IFERROR(ROUND(C" + k + "/B" + k + ",1),0)", Math.round(b.movilizados / cuantos * 10) / 10),
          formula("SUM(" + col("K") + ")", b.no),
          formula("COUNTIF(" + col("B") + ",\"SIN DESPACHO\")", b.sd),
          formula("SUMIF(" + col("B") + ",\"SIN DESPACHO\"," + col("J") + ")", b.sdPersonas),
          formula("SUM(" + col("Q") + ")", b.gestores), b.base || null]);
      } else {
        B.poner([b.interno, 0, 0, 0, 0, 0, 0, 0, b.base || null]);
      }
      B.pintar(k, 3, COLOR_VAV.verde);
      if (b.sd) B.pintar(k, 6, COLOR_VAV.rojo);
    });
    if (buses.length) {
      var u = B.ultima, t = B.ultima + 1;
      var suma = function (c, valor) { return formula("SUM(" + c + "2:" + c + u + ")", valor); };
      var total = function (campo) { return buses.reduce(function (s, b) { return s + b[campo]; }, 0); };
      var todos = viajes.length, movilizados = total("movilizados");
      B.poner(["TODA LA FLOTA", suma("B", todos), suma("C", movilizados),
        formula("IFERROR(ROUND(C" + t + "/B" + t + ",1),0)", todos ? Math.round(movilizados / todos * 10) / 10 : 0),
        suma("E", total("no")), suma("F", total("sd")), suma("G", total("sdPersonas")), suma("H", total("gestores")), null],
        null, true);
    }
    B.cerrar();

    // ------------------------------------------------------------------ cómo se lee
    var N = libro.addWorksheet("Notas");
    [
      "Viaje a viaje sacado del Portal de Control, con lo que publica el programa de la tarjeta en Supabase.",
      "Renglones verdes: cada vez que se abrió la puerta y subió alguien. Renglón azul: el total del viaje (ámbar: sin despacho; rojo: el sensor pasó de " + TOPE + ").",
      "TARJETA: viene con los pasajeros que el conductor escribió en \"Mi tarjeta\". Si hay un número, aunque sea 0, manda sobre el sensor. Se puede cambiar o borrar y todo se recalcula.",
      "CONTEO SENSOR: lo que contó la puerta, sin los gestores que subieron con su código y con el tope de " + TOPE + " por viaje.",
      "CONDUCTOR REPORTA: los pasajeros y los tiquetes que el conductor reportó en su tarjeta del portal, en el renglón azul de cada viaje. Vacío: no lo ha escrito. No cambian aunque se cambie la TARJETA.",
      "No trae la hoja \"Fuera de la ruta\" ni las aperturas de puerta sin viaje (patio, taller, aseo): esas solo salen en el Excel del programa de Python.",
    ].forEach(function (t) { N.addRow([t]); });
    N.getColumn(1).width = 120;
  }

  // Descarga un archivo armado en el navegador.
  function descargar(blob, nombre) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = nombre;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }

  // Toda la flota del día, o solo la base escogida (los otros filtros no cuentan: es el informe del día).
  async function excelViajeAViaje() {
    var d = state.dia;
    if (!d.filas || !d.filas.length || d.armandoExcel) return;
    var fecha = d.fecha;
    var base = d.conBases ? $("diaBase").value : "";
    var boton = $("diaExcel");
    d.armandoExcel = true;
    boton.disabled = true;
    boton.textContent = "Armando el Excel…";
    var listo = empezarCarga("Armando el Excel viaje a viaje…");
    try {
      var res = await Promise.all([
        cargarExcelJS(),
        traerTodo(function () {
          return client.from("tarjeta_viajes").select("clave,detalle,cancelado_sonar").eq("dia", fecha).order("clave");
        }),
      ]);
      if (d.fecha !== fecha) return;
      var extra = {};
      res[1].forEach(function (x) { extra[x.clave] = x; });
      var filas = (base ? d.filas.filter(function (f) { return f.base === base; }) : d.filas).slice().sort(function (a, b) {
        return compararInternos(a.interno, b.interno) || String(a.hora_salida).localeCompare(String(b.hora_salida)) ||
          String(a.clave).localeCompare(String(b.clave));
      });
      var sinViajes = (d.sinViajes || []).filter(function (e) { return !base || e.base === base; });
      var libro = new res[0].Workbook();
      libro.creator = "Portal de Control · Combuses";
      libro.calcProperties.fullCalcOnLoad = true;
      armarViajeAViaje(libro, filas, extra, sinViajes);
      var datos = await libro.xlsx.writeBuffer();
      descargar(new Blob([datos], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
        "viaje_a_viaje_" + fecha + (base ? "_" + base.replace(/\s+/g, "") : "") + ".xlsx");
    } catch (err) {
      aviso("No se pudo armar el Excel: " + textoError(err), "mal");
    } finally {
      listo();
      d.armandoExcel = false;
      boton.textContent = "Excel viaje a viaje";
      boton.disabled = !(state.dia.filas && state.dia.filas.length);
    }
  }

  // ================================================================ INFORMES
  function abrirInformes() {
    if (!$("infHasta").value) {
      var hasta = state.dia.fecha || diaDeHoy();
      $("infHasta").value = hasta;
      $("infDesde").value = sumarDias(hasta, -6);
    }
    pintarInforme();
  }

  var POR = {
    interno: { titulo: "Bus", clave: function (f) { return f.interno; } },
    conductor: { titulo: "Conductor", clave: function (f) { return f.conductor || "(sin nombre en Sonar)"; } },
    ruta: { titulo: "Ruta", clave: function (f) {
      if (f.sin_despacho) return f.itinerario_estimado ? f.itinerario_estimado + " · " + nombreItinerario(f.itinerario_estimado) + " (sin despacho)" : "Sin despacho";
      return f.ruta ? f.ruta + " · " + (rutaLegible(f.itinerario) || "") : "Sin itinerario";
    } },
    dia: { titulo: "Día", clave: function (f) { return f.dia; } },
    base: { titulo: "Base", clave: function (f) { return f.base || SIN_BASE; } },
  };

  // La base escogida para el informe ("" = todas). Agrupado por base salen todas.
  function baseDelInforme() {
    var inf = state.inf;
    return inf.conBases && inf.por !== "base" ? inf.base : "";
  }

  // Los viajes del informe, solo de la base escogida si hay una.
  function filasInforme() {
    var base = baseDelInforme();
    if (!state.inf.filas || !base) return state.inf.filas;
    return state.inf.filas.filter(function (f) { return f.base === base; });
  }

  function esDeLaBase(interno, dia) {
    var base = baseDelInforme();
    return !base || baseEn(state.inf.porBus, interno, dia) === base;
  }

  // Los días en que un bus tuvo un aviso (dejó de reportar, sensor sin datos...), de la base escogida.
  function avisosInforme() {
    return (state.inf.estados || []).filter(function (e) { return tieneAvisos(e) && esDeLaBase(e.interno, e.dia); });
  }

  async function consultarInforme(ev) {
    if (ev) ev.preventDefault();
    var inf = state.inf;
    var desde = $("infDesde").value, hasta = $("infHasta").value;
    if (!esFecha(desde) || !esFecha(hasta)) return aviso("Escoja las dos fechas.", "mal");
    if (desde > hasta) return aviso("La fecha de inicio va antes que la final.", "mal");
    if (diasEntre(desde, hasta) + 1 > cfg.INFORME_MAX_DIAS) return aviso("Son muchos días: máximo " + cfg.INFORME_MAX_DIAS + " por informe.", "mal");
    inf.desde = desde;
    inf.hasta = hasta;
    inf.por = $("infPor").value;
    inf.orden = inf.por === "conductor" ? { campo: "difPlata", desc: false } : inf.por === "dia" ? { campo: "clave", desc: false } : { campo: "clave", desc: false };
    inf.filas = null;
    inf.error = null;
    inf.cargando = true;
    inf.progreso = 0;
    var turno = inf.turno = (inf.turno || 0) + 1;
    var listo = empezarCarga("Haciendo el informe del " + fechaCorta(desde) + " al " + fechaCorta(hasta) + "…");
    $("infExcel").disabled = true;
    pintarInforme();
    try {
      var bases = traerBases(desde, hasta).catch(function () { return null; });
      var estados = traerTodo(function () {
        return client.from("tarjeta_buses_dia").select(CAMPOS_ESTADO_BUS).gte("dia", desde).lte("dia", hasta)
          .order("dia").order("interno");
      }).catch(function () { return null; });
      var filas = await traerTodo(function () {
        return client.from("v_tarjeta_viajes").select(CAMPOS_VIAJE).gte("dia", desde).lte("dia", hasta)
          .order("dia").order("interno").order("hora_salida").order("clave");
      }, function (cuantos) {
        listo.detalle(miles(cuantos) + " viajes hasta ahora");
        if (turno !== inf.turno) return;
        inf.progreso = cuantos;
        pintarInforme();
      });
      var porBus = await bases;
      var lista = await estados;
      if (turno !== inf.turno) return;
      ponerBases(filas, porBus);
      inf.estados = lista;
      inf.porBus = porBus;
      inf.conBases = !!porBus;
      inf.filas = filas;
    } catch (err) {
      if (turno === inf.turno) inf.error = err;
    } finally {
      listo();
      if (turno === inf.turno) {
        inf.cargando = false;
        $("infExcel").disabled = !inf.filas || !inf.filas.length;
        pintarInforme();
      }
    }
  }

  function pintarInforme() {
    var inf = state.inf;
    var cuerpo = $("infCuerpo");
    if (inf.cargando) {
      cuerpo.innerHTML = '<p class="progreso">Trayendo los viajes… ' + (inf.progreso ? miles(inf.progreso) + " hasta ahora" : "") + "</p>";
      return;
    }
    if (inf.error) {
      cuerpo.innerHTML = cajaError("No se pudo hacer el informe: " + textoError(inf.error), "recargar-informe");
      return;
    }
    if (!inf.filas) {
      cuerpo.innerHTML = '<p class="vacio">Escoja las fechas y cómo agrupar: el informe sale solo.<br>' +
        "Por conductor sale primero el que más plata dice de menos frente al sensor.</p>";
      return;
    }
    if (!inf.filas.length) {
      cuerpo.innerHTML = '<p class="vacio">No hay viajes publicados entre esas fechas.</p>';
      return;
    }
    var selBase = $("infBase");
    selBase.closest("label").hidden = !inf.conBases || inf.por === "base";
    if (inf.conBases) opcionesBases(selBase, inf.filas, inf.base);
    if (inf.conBases && inf.por !== "base") inf.base = selBase.value;
    var base = baseDelInforme();
    var filas = filasInforme();
    var por = POR[inf.por];
    var grupos = resumir(filas, por.clave);
    var todo = nuevoResumen("todo");
    filas.forEach(function (f) { sumarViaje(todo, f); });
    var o = inf.orden;
    var html = '<div class="totales">' + totalesHtml(todo,
      '<div class="total"><span>' + (inf.desde === inf.hasta ? "Día" : "Días") + "</span><strong>" + (diasEntre(inf.desde, inf.hasta) + 1) +
        "</strong><small>" + esc(inf.desde === inf.hasta ? fechaCorta(inf.desde) : fechaCorta(inf.desde) + " a " + fechaCorta(inf.hasta)) +
        (base ? " · " + esc(base) : "") + "</small></div>" + cajaAvisosInforme()) + "</div>";
    html += '<div class="tabla-caja"><table><thead><tr>' +
      thOrden("clave", por.titulo, o) +
      (inf.por === "interno" ? "<th>Conductores</th>" : inf.por === "conductor" ? "<th>Buses</th>" : "<th>Buses</th>") +
      thOrden("viajes", "Viajes", o, true) + thOrden("sensor", "Sensor", o, true) + thOrden("plataSensor", "$ Sensor", o, true) +
      thOrden("conductorP", "Conductor dice", o, true) + thOrden("plataConductor", "$ Conductor", o, true) +
      thOrden("difPlata", "Diferencia", o, true) + thOrden("civicas", "Cívicas", o, true) + thOrden("tiquetes", "Tiquetes", o, true) +
      thOrden("estado", "Por revisar", o) + "</tr></thead><tbody>";
    ordenar(grupos, o, inf.por === "interno").forEach(function (r) {
      var nombre = inf.por === "dia" ? fechaLarga(r.clave) : inf.por === "conductor" ? capitalizar(r.clave) : r.clave;
      var quienes = inf.por === "interno" ? r.conductores.map(capitalizar).join(", ") : r.buses.slice().sort(compararInternos).join(", ");
      var enlace = inf.por === "interno" && r.dias.length === 1 ? ' class="fila-link" tabindex="0" data-bus="' + esc(r.clave) + '" data-fecha="' + esc(r.dias[0]) + '"'
        : inf.por === "dia" ? ' class="fila-link" tabindex="0" data-dia="' + esc(r.clave) + '"' : "";
      var debajo = inf.por === "interno" ? [r.placa].concat(inf.conBases && !base ? r.bases : []).filter(Boolean).join(" · ") : "";
      html += "<tr" + enlace + "><td><strong>" + esc(nombre) + "</strong>" + (debajo ? '<span class="menor">' + esc(debajo) + "</span>" : "") + "</td>" +
        '<td><span class="menor" style="font-size:13px">' + esc(quienes) + "</span></td>" +
        celdasNumeros(r) + "<td>" + chipsEstado(r) + "</td></tr>";
    });
    html += '</tbody><tfoot><tr><td colspan="2">' + grupos.length + " " + (grupos.length === 1 ? "renglón" : "renglones") + "</td>" +
      celdasNumeros(todo) + "<td></td></tr></tfoot></table></div>";
    html += '<p class="pie">' + miles(filas.length) + " viajes" + (base ? " de la " + esc(base) : "") + ". Diferencia = lo que dice el conductor menos lo del sensor, en los viajes que ya llegaron y en que el conductor escribió." +
      " El Excel trae este resumen, cada viaje, las correcciones y los daños del validador.</p>";
    cuerpo.innerHTML = html;
  }

  function cajaAvisosInforme() {
    if (!state.inf.estados) {
      return '<div class="total"><span>Avisos de los buses</span><strong>—</strong><small>todavía no está el estado de los buses</small></div>';
    }
    var avisos = avisosInforme();
    var buses = {};
    avisos.forEach(function (e) { buses[e.interno] = true; });
    var nb = Object.keys(buses).length;
    return '<div class="total"' + (avisos.length ? ' data-tono="mal"' : ' data-tono="bien"') + "><span>Avisos de los buses</span><strong>" +
      avisos.length + "</strong><small>" + (avisos.length ? "en " + nb + (nb === 1 ? " bus" : " buses") + " · el detalle va en el Excel"
        : "todos reportaron bien") + "</small></div>";
  }

  // Lo que se corrigió entre esas fechas: cada corrección con el número de antes.
  async function correccionesEntre(desde, hasta) {
    var salida = [];
    for (var tipo in TIPOS) {
      var t = TIPOS[tipo];
      var campos = CAMPOS_REGISTRO + "," + t.columna;
      var corr = await traerTodo(function () {
        return client.from(t.tabla).select(campos).not("corrige_a", "is", null).gte("dia", desde).lte("dia", hasta).order("id");
      });
      if (!corr.length) continue;
      var ids = corr.map(function (x) { return x.corrige_a; });
      var antes = {};
      for (var i = 0; i < ids.length; i += 200) {
        var res = await conTiempo(client.from(t.tabla).select("id," + t.columna).in("id", ids.slice(i, i + 200)));
        if (res.error) throw res.error;
        (res.data || []).forEach(function (x) { antes[x.id] = x[t.columna]; });
      }
      corr.forEach(function (x) {
        salida.push({ "Día": x.dia, "Bus": x.interno, "Viaje (número de despacho)": x.clave_viaje, "Qué": t.nombre,
          "Decía": antes[x.corrige_a], "Quedó": x[t.columna], "Por qué": x.motivo || "", "Quién": x.escrita_por_correo || "",
          "Cuándo": momento(x.escrita_en) });
      });
    }
    return salida;
  }

  async function excelInforme() {
    if (!window.XLSX) return aviso("No cargó la herramienta del Excel. Revise el internet y recargue.", "mal");
    var inf = state.inf;
    if (!inf.filas || !inf.filas.length) return;
    var boton = $("infExcel");
    boton.disabled = true;
    boton.textContent = "Armando el Excel…";
    var listo = empezarCarga("Armando el Excel del informe…");
    try {
      var por = POR[inf.por];
      var filas = filasInforme();
      var resumen = ordenar(resumir(filas, por.clave), inf.orden, inf.por === "interno").map(function (r) {
        var fila = {};
        fila[por.titulo] = inf.por === "conductor" ? capitalizar(r.clave) : r.clave;
        if (inf.conBases && inf.por !== "base") fila["Base"] = r.bases.slice().sort(compararBases).join(", ");
        fila["Viajes"] = r.viajes;
        fila["Sin despacho"] = r.sd;
        fila["Pasajeros sensor"] = r.sensor;
        fila["$ sensor"] = r.plataSensor;
        fila["Pasajeros conductor"] = r.escribio ? r.conductor : "";
        fila["$ conductor"] = r.escribio ? r.plataConductor : "";
        fila["$ tiquetes"] = r.conReparto ? r.enTiquetes : "";
        fila["$ cívica"] = r.conReparto ? r.enCivica : "";
        fila["$ efectivo"] = r.conReparto ? r.enEfectivo : "";
        fila["$ cívica o efectivo (sin separar)"] = r.porSeparar || "";
        fila["$ sin repartir (faltan tiquetes)"] = r.sinRepartir || "";
        fila["Viajes con la cuenta mal"] = r.cuentaMal;
        fila["Viajes sin pasajeros del conductor"] = r.faltaPasajeros;
        fila["Diferencia pasajeros"] = r.comparados ? r.dif : "";
        fila["Diferencia $"] = r.comparados ? r.difPlata : "";
        fila["Viajes que no cuadran"] = r.noCuadran;
        fila["Cívicas"] = r.civicas;
        fila["Tiquetes"] = r.tiquetes;
        fila["Daños por revisar"] = r.danos;
        fila["Cívica por revisar"] = r.revisarCivica;
        fila["Viajes corregidos"] = r.corregidos;
        if (inf.por === "interno") fila["Conductores"] = r.conductores.map(capitalizar).join(", ");
        else fila["Buses"] = r.buses.slice().sort(compararInternos).join(", ");
        return fila;
      });
      var res = await Promise.all([
        correccionesEntre(inf.desde, inf.hasta),
        traerTodo(function () {
          return client.from("civica_danos").select("*").gte("dia", inf.desde).lte("dia", inf.hasta).order("dia").order("interno");
        }),
      ]);
      var correcciones = res[0].filter(function (x) { return esDeLaBase(x["Bus"], x["Día"]); });
      var danos = res[1].filter(function (d) { return esDeLaBase(d.interno, d.dia); }).map(function (d) {
        return { "Día": d.dia, "Bus": d.interno, "Viaje (número de despacho)": d.clave_viaje,
          "El viejo quedó en": d.lectura_final_viejo == null ? "" : d.lectura_final_viejo, "El nuevo arrancó en": d.lectura_inicial_nuevo,
          "Qué pasó": d.descripcion, "Estado": d.estado, "Reportó": d.nombre || d.reportado_por_correo || "",
          "Cuándo": momento(d.reportado_en), "Revisó": d.revisado_por_correo || "", "Nota": d.nota_revision || "" };
      });
      var libro = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(libro, hojaDe(resumen, { Conductores: 50, Buses: 30, Conductor: 34 }), "Resumen por " + por.titulo.toLowerCase());
      XLSX.utils.book_append_sheet(libro, hojaDe(filas.map(filaExcel), { Conductor: 34, Itinerario: 34 }), "Viajes");
      XLSX.utils.book_append_sheet(libro, hojaDe(correcciones.length ? correcciones : [{ "Correcciones": "Ninguna entre esas fechas" }], { "Por qué": 40 }), "Correcciones");
      XLSX.utils.book_append_sheet(libro, hojaDe(danos.length ? danos : [{ "Daños del validador": "Ninguno entre esas fechas" }], { "Qué pasó": 40 }), "Daños del validador");
      var avisos = avisosInforme().map(function (e) {
        var eb = ESTADO_BUS[e.estado];
        return { "Día": e.dia, "Bus": e.interno, "Base": inf.conBases ? baseEn(inf.porBus, e.interno, e.dia) : "",
          "Cómo quedó": eb ? eb[1] : e.estado === "ok" ? "Bien (se arregló)" : e.estado, "Qué pasó": textoAvisos(e),
          "Último GPS que tenía Sonar": e.ultimo_gps ? momento(e.ultimo_gps) : "",
          "Viajes": e.viajes == null ? "" : e.viajes, "Pasajeros sensor": e.pasajeros == null ? "" : e.pasajeros,
          "Revisado": momento(e.revisado_en || e.intento_en) };
      });
      XLSX.utils.book_append_sheet(libro, hojaDe(avisos.length ? avisos : [{ "Avisos de los buses": inf.estados
        ? "Ningún bus dejó de reportar entre esas fechas" : "Todavía no está el estado de los buses" }], { "Qué pasó": 70 }), "Avisos de los buses");
      var base = baseDelInforme();
      XLSX.writeFile(libro, "informe_" + inf.por + (base ? "_" + base.replace(/\s+/g, "") : "") + "_" + inf.desde + "_a_" + inf.hasta + ".xlsx");
    } catch (err) {
      aviso("No se pudo armar el Excel: " + textoError(err), "mal");
    } finally {
      listo();
      boton.disabled = false;
      boton.textContent = "Descargar Excel";
    }
  }

  // ================================================================ aplicación
  // Instalarlo como aplicación (PWA) y las versiones nuevas. El service worker (sw.js) guarda la página
  // para que abra rápido; lo de Supabase nunca lo guarda. Una versión nueva queda en espera hasta que la
  // persona toca "Actualizar": así no se recarga a mitad de una corrección.
  var app = { esperando: null, aplicando: false, instalar: null };

  function nuevaVersionLista(worker) {
    app.esperando = worker;
    $("nuevaVersion").hidden = false;
    try {                                   // la versión que trae, para decirla
      var canal = new MessageChannel();
      canal.port1.onmessage = function (ev) {
        if (ev.data) $("nuevaVersionTexto").textContent = "Hay una versión nueva del portal (" + ev.data + ").";
      };
      worker.postMessage({ type: "VERSION" }, [canal.port2]);
    } catch (_) {}
  }

  function seguirInstalacion(worker) {
    if (!worker) return;
    function revisar() {
      // Sin controlador es la primera instalación: no hay versión vieja que cambiar.
      if (worker.state === "installed" && navigator.serviceWorker.controller) nuevaVersionLista(worker);
    }
    worker.addEventListener("statechange", revisar);
    revisar();
  }

  function iniciarAplicacion() {
    $("entrarVersion").textContent = cfg.VERSION || "";
    $("btnActualizar").addEventListener("click", function () {
      // Si otra pestaña ya la activó, basta con recargar esta.
      if (!app.esperando || app.esperando.state === "activated") { location.reload(); return; }
      app.aplicando = true;
      this.disabled = true;
      app.esperando.postMessage({ type: "SKIP_WAITING" });
    });

    // Instalar: Chrome y Edge lo ofrecen; el botón sale solo cuando se puede.
    window.addEventListener("beforeinstallprompt", function (ev) {
      ev.preventDefault();
      app.instalar = ev;
      $("btnInstalar").hidden = false;
    });
    $("btnInstalar").addEventListener("click", function () {
      if (!app.instalar) return;
      app.instalar.prompt();
      app.instalar.userChoice.then(function () { app.instalar = null; $("btnInstalar").hidden = true; });
    });
    window.addEventListener("appinstalled", function () {
      app.instalar = null;
      $("btnInstalar").hidden = true;
      aviso("Quedó instalado: búsquelo como \"Control\" en el menú Inicio o en el escritorio.");
    });

    if (!("serviceWorker" in navigator)) return;
    var sw = navigator.serviceWorker;
    var teniaControlador = !!sw.controller;
    sw.addEventListener("controllerchange", function () {
      if (app.aplicando) { location.reload(); return; }
      // Otra pestaña activó la versión nueva: esta sigue con la vieja hasta recargar.
      if (teniaControlador) { app.esperando = null; $("nuevaVersion").hidden = false; }
      teniaControlador = true;
    });
    function buscar() {
      if (app.reg && !document.hidden && navigator.onLine) app.reg.update().catch(function () {});
    }
    function registrar() {
      sw.register("./sw.js", { scope: "./", updateViaCache: "none" }).then(function (reg) {
        app.reg = reg;
        if (reg.waiting && sw.controller) nuevaVersionLista(reg.waiting);
        seguirInstalacion(reg.installing);  // revisión que el navegador ya había empezado
        reg.addEventListener("updatefound", function () { seguirInstalacion(reg.installing); });
        setInterval(buscar, cfg.ACTUALIZACION_VERIFICAR_MS || 30 * 60 * 1000);
        document.addEventListener("visibilitychange", buscar);
      }).catch(function (err) { console.warn("[control] service worker no registrado:", err); });
    }
    if (document.readyState === "complete") registrar();
    else window.addEventListener("load", registrar);
  }

  // ================================================================ eventos
  function iniciar() {
    iniciarAplicacion();
    $("infSub").textContent += " Cada día va " + textoCorte() + ".";
    $("formEntrar").addEventListener("submit", alEntrar);
    $("btnSalir").addEventListener("click", async function () {
      // Solo este navegador: la misma cuenta puede estar abierta en otros PC (y signOut() sin
      // nada cierra la sesión en todos).
      try { await client.auth.signOut({ scope: "local" }); } catch (_) {}
      mostrarEntrar();
    });
    window.addEventListener("hashchange", enrutar);

    // Día
    alCambiarFechas(["diaFecha"], function () { location.hash = "#/dia/" + $("diaFecha").value; });
    $("diaAntes").addEventListener("click", function () { location.hash = "#/dia/" + sumarDias(state.dia.fecha, -1); });
    $("diaDespues").addEventListener("click", function () { location.hash = "#/dia/" + sumarDias(state.dia.fecha, 1); });
    $("diaHoy").addEventListener("click", function () { location.hash = "#/dia/" + diaDeHoy(); });
    $("diaActualizar").addEventListener("click", function () { cargarDia(); });
    $("diaExcel").addEventListener("click", excelViajeAViaje);

    // Por base
    alCambiarFechas(["basesFecha"], function () { location.hash = "#/bases/" + $("basesFecha").value; });
    $("basesAntes").addEventListener("click", function () { location.hash = "#/bases/" + sumarDias(state.dia.fecha, -1); });
    $("basesDespues").addEventListener("click", function () { location.hash = "#/bases/" + sumarDias(state.dia.fecha, 1); });
    $("basesHoy").addEventListener("click", function () { location.hash = "#/bases/" + diaDeHoy(); });
    $("basesActualizar").addEventListener("click", function () { cargarDia(); });

    $("diaBuscar").addEventListener("input", function () { state.dia.buscar = this.value; pintarDia(); });
    $("diaRuta").addEventListener("change", function () { state.dia.ruta = this.value; pintarDia(); });
    $("diaBase").addEventListener("change", function () {
      state.dia.base = state.inf.base = this.value;
      guardarBase(this.value);
      pintarDia();
    });
    $("diaSinLlenar").addEventListener("click", function (ev) {
      if (ev.target.closest('[data-accion="ver-sin-llenar"]')) verSinLlenar();
      if (ev.target.closest('[data-accion="todos-sin-llenar"]')) {
        state.dia.verTodosSinLlenar = !state.dia.verTodosSinLlenar;
        pintarDia();
      }
    });
    $("diaFiltros").addEventListener("click", function (ev) {
      var b = ev.target.closest("[data-filtro]");
      if (!b) return;
      state.dia.filtro = b.getAttribute("data-filtro");
      Array.prototype.forEach.call(this.querySelectorAll("[data-filtro]"), function (x) {
        x.setAttribute("aria-pressed", String(x === b));
      });
      pintarDia();
    });

    // Bus
    $("busForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var interno = $("busNumero").value.trim();
      var fecha = $("busFecha").value;
      if (!interno || !esFecha(fecha)) return aviso("Escriba el bus y el día.", "mal");
      var destino = "#/bus/" + encodeURIComponent(interno) + "/" + fecha;
      if (location.hash === destino) {
        state.bus.filas = null;
        state.bus.error = null;
        pintarBus();
        cargarBus();
      } else {
        location.hash = destino;
      }
    });
    alCambiarFechas(["busFecha"], function () { if ($("busNumero").value.trim()) $("busForm").requestSubmit(); });
    // escoger la base deja sus buses en la lista y, si el bus abierto no es de esa base, abre el primero
    $("busBase").addEventListener("change", function () {
      var b = state.bus;
      b.filtroBase = this.value;
      state.dia.base = state.inf.base = this.value;
      guardarBase(this.value);
      pintarListaBuses(b.interno);
      var buses = busesDeLaLista(b.listaFecha);
      if (this.value && b.interno && buses[b.interno] !== this.value && b.listaBuses.length) {
        var primero = b.listaBuses.filter(function (k) { return buses[k] === b.filtroBase; })[0];
        if (primero) irAlBus(primero);
      }
    });
    $("busNumero").addEventListener("change", function () { irAlBus(this.value); });
    $("busAntes").addEventListener("click", function () { moverBus(-1); });
    $("busDespues").addEventListener("click", function () { moverBus(1); });
    $("busExcel").addEventListener("click", excelBus);
    $("busImprimir").addEventListener("click", function () { window.print(); });

    // Informes
    $("infForm").addEventListener("submit", consultarInforme);
    alCambiarFechas(["infDesde", "infHasta"], function () {
      if ($("infDesde").value <= $("infHasta").value) consultarInforme();     // si la de inicio quedó después, espera la otra
    });
    $("infPor").addEventListener("change", function () {
      var inf = state.inf;
      if (!inf.filas || inf.cargando || inf.desde !== $("infDesde").value || inf.hasta !== $("infHasta").value) return;
      inf.por = this.value;
      inf.orden = { campo: inf.por === "conductor" ? "difPlata" : "clave", desc: false };
      pintarInforme();
    });
    $("infBase").addEventListener("change", function () {
      state.inf.base = state.dia.base = this.value;
      guardarBase(this.value);
      pintarInforme();
    });
    $("infExcel").addEventListener("click", excelInforme);

    // Personal de la empresa (antes Gestores)
    alCambiarFechas(["gesFecha"], function () { location.hash = "#/gestores/" + $("gesFecha").value; });
    $("gesAntes").addEventListener("click", function () { location.hash = "#/gestores/" + sumarDias(state.ges.fecha, -1); });
    $("gesDespues").addEventListener("click", function () { location.hash = "#/gestores/" + sumarDias(state.ges.fecha, 1); });
    $("gesHoy").addEventListener("click", function () { location.hash = "#/gestores/" + diaDeHoy(); });
    $("gesActualizar").addEventListener("click", function () { cargarGestores(); });

    // Por conductor (sql v15)
    alCambiarFechas(["conFecha"], function () { location.hash = "#/conductores/" + $("conFecha").value; });
    $("conAntes").addEventListener("click", function () { location.hash = "#/conductores/" + sumarDias(state.con.fecha, -1); });
    $("conDespues").addEventListener("click", function () { location.hash = "#/conductores/" + sumarDias(state.con.fecha, 1); });
    $("conHoy").addEventListener("click", function () { location.hash = "#/conductores/" + diaDeHoy(); });
    $("conActualizar").addEventListener("click", function () { cargarConductores(); });
    $("conBase").addEventListener("change", function () {
      state.con.base = state.dia.base = state.inf.base = this.value;
      guardarBase(this.value);
      pintarConductores();
    });
    $("conEstado").addEventListener("change", function () { state.con.estado = this.value; pintarConductores(); });
    $("conExcel").addEventListener("click", excelConductores);

    // Alistamiento (sql v16)
    alCambiarFechas(["alistFecha"], function () { location.hash = "#/alistamiento/" + $("alistFecha").value; });
    $("alistAntes").addEventListener("click", function () { location.hash = "#/alistamiento/" + sumarDias(state.alist.fecha, -1); });
    $("alistDespues").addEventListener("click", function () { location.hash = "#/alistamiento/" + sumarDias(state.alist.fecha, 1); });
    $("alistHoy").addEventListener("click", function () { location.hash = "#/alistamiento/" + diaDeHoy(); });
    $("alistActualizar").addEventListener("click", function () { cargarAlistamiento(); });
    $("alistBase").addEventListener("change", function () {
      state.alist.base = state.con.base = state.dia.base = state.inf.base = this.value;
      guardarBase(this.value);
      pintarAlistamiento();
    });
    $("alistEstado").addEventListener("change", function () { state.alist.estado = this.value; pintarAlistamiento(); });
    $("alistExcel").addEventListener("click", excelAlistamiento);
    alCambiarFechas(["preopFecha"], function () { location.hash = "#/preoperacional/" + $("preopFecha").value; });
    $("preopAntes").addEventListener("click", function () { location.hash = "#/preoperacional/" + sumarDias(state.preop.fecha, -1); });
    $("preopDespues").addEventListener("click", function () { location.hash = "#/preoperacional/" + sumarDias(state.preop.fecha, 1); });
    $("preopHoy").addEventListener("click", function () { location.hash = "#/preoperacional/" + diaDeHoy(); });
    $("preopActualizar").addEventListener("click", function () { cargarPreop(); });
    $("preopRuta").addEventListener("change", function () { state.preop.ruta = this.value; pintarPreop(); });
    $("preopFiltro").addEventListener("change", function () { state.preop.filtro = this.value; pintarPreop(); });
    $("preopExcel").addEventListener("click", excelPreop);

    // Novedades del conductor
    $("novForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var desde = $("novDesde").value, hasta = $("novHasta").value;
      if (!esFecha(desde) || !esFecha(hasta)) return aviso("Escoja las dos fechas.", "mal");
      var nuevo = "#/novedades/" + desde + "/" + hasta;
      if (location.hash === nuevo) { state.nov.lista = null; pintarNovedades(); cargarNovedades(); }
      else location.hash = nuevo;
    });
    alCambiarFechas(["novDesde", "novHasta"], function () {
      if ($("novDesde").value <= $("novHasta").value) location.hash = "#/novedades/" + $("novDesde").value + "/" + $("novHasta").value;
    });
    $("novHoy").addEventListener("click", function () { var h = diaDeHoy(); location.hash = "#/novedades/" + h + "/" + h; });
    $("novTipo").addEventListener("change", function () { state.nov.tipo = this.value; pintarNovedades(); });

    // Movilidad
    $("movForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var desde = $("movDesde").value, hasta = $("movHasta").value;
      if (!esFecha(desde) || !esFecha(hasta)) return aviso("Escoja las dos fechas.", "mal");
      var nuevo = "#/movilidad/" + desde + "/" + hasta;
      if (location.hash === nuevo) { state.mov.filas = null; pintarMovilidad(); cargarMovilidad(); }
      else location.hash = nuevo;
    });
    alCambiarFechas(["movDesde", "movHasta"], function () {
      if ($("movDesde").value <= $("movHasta").value) location.hash = "#/movilidad/" + $("movDesde").value + "/" + $("movHasta").value;
    });
    $("movExcel").addEventListener("click", excelMovilidad);
    // Los filtros de la Base de datos, como en 700control
    $("movDia").addEventListener("change", function () { state.mov.filtro.dia = this.value; pintarMovilidad(); });
    $("movBase").addEventListener("change", function () { state.mov.filtro.base = this.value; pintarMovilidad(); });
    $("movDifNeg").addEventListener("click", function () { state.mov.filtro.difNeg = !state.mov.filtro.difNeg; pintarMovilidad(); });
    $("movMetro20").addEventListener("click", function () { state.mov.filtro.metro20 = !state.mov.filtro.metro20; pintarMovilidad(); });
    $("movBuscar").addEventListener("input", function () { state.mov.filtro.texto = this.value; pintarTablaMov(); });
    $("movVehiculos").addEventListener("click", abrirVehiculosMov);
    $("movMifare").addEventListener("click", function () { $("movMifareArchivo").click(); });
    $("movMifareArchivo").addEventListener("change", function () {
      var lista = Array.prototype.slice.call(this.files || []);
      this.value = "";                                        // para poder escoger el mismo archivo otra vez
      if (lista.length) cargarMetro(lista);
    });
    $("movLimpiar").addEventListener("click", function () { state.mov.filtro = filtroMovVacio(); pintarMovilidad(); });
    $("movCuerpo").addEventListener("toggle", function (ev) {
      if (ev.target.id === "movResumen") state.mov.resumenAbierto = ev.target.open;
    }, true);

    // Clics dentro de las tablas y la tarjeta
    document.addEventListener("click", function (ev) {
      var t = ev.target;
      var el;
      if ((el = t.closest("[data-accion]"))) {
        var accion = el.getAttribute("data-accion");
        if (accion === "recargar-dia") cargarDia();
        else if (accion === "recargar-bus") { state.bus.error = null; pintarBus(); cargarBus(); }
        else if (accion === "recargar-informe") consultarInforme();
        else if (accion === "recargar-gestores") cargarGestores();
        else if (accion === "recargar-conductores") cargarConductores();
        else if (accion === "recargar-alistamiento") cargarAlistamiento();
        else if (accion === "recargar-preop") cargarPreop();
        else if (accion === "recargar-movilidad") cargarMovilidad();
        else if (accion === "recargar-novedades") cargarNovedades();
        else if (accion === "recargar-fila") cargarFila();
        return;
      }
      if (t.closest("[data-cerrar-hoja]") || t === $("hoja")) return cerrarHoja();
      if ((el = t.closest("[data-mov-ajuste]"))) return abrirAjusteMov(el.getAttribute("data-mov-ajuste"), el.getAttribute("data-mov-ajuste-dia"));
      if ((el = t.closest("[data-mov-anular]"))) return abrirAnularAjuste(el.getAttribute("data-mov-anular"));
      if ((el = t.closest("th[data-orden]"))) {
        var orden = state.vista === "informes" ? state.inf.orden : state.dia.orden;
        cambiarOrden(orden, el.getAttribute("data-orden"));
        return state.vista === "informes" ? pintarInforme() : pintarDia();
      }
      if ((el = t.closest("[data-corregir]"))) return abrirCorregir(el.getAttribute("data-corregir"), el.getAttribute("data-clave"));
      if ((el = t.closest("[data-foto]"))) return verFoto(el.getAttribute("data-foto"));
      if ((el = t.closest("[data-dano-aprobar]"))) return abrirRevisarDano(el.getAttribute("data-dano-aprobar"), true);
      if ((el = t.closest("[data-dano-rechazar]"))) return abrirRevisarDano(el.getAttribute("data-dano-rechazar"), false);
      if ((el = t.closest("[data-selfie]"))) return verSelfie(el.getAttribute("data-selfie"));
      if ((el = t.closest("[data-nov-video]"))) return verVideoNovedad(el.getAttribute("data-nov-video"));
      if ((el = t.closest("[data-nov-anular]"))) return abrirAnularNovedad(el.getAttribute("data-nov-anular"));
      if ((el = t.closest("[data-per-anular]"))) return abrirAnularPersonal(el.getAttribute("data-per-anular"));
      if (clicAlarmas(t)) return;
      if ((el = t.closest("[data-fila-sacar]"))) return abrirSacarAMano(el.getAttribute("data-fila-sacar"));
      if (t.closest("a, input, textarea, select, form")) return;
      if ((el = t.closest("tr[data-mov-dia]"))) {
        var dia = el.getAttribute("data-mov-dia");
        state.mov.filtro.dia = state.mov.filtro.dia === dia ? "" : dia;     // el mismo otra vez: todos los días
        return pintarMovilidad();
      }
      if ((el = t.closest("tr[data-viaje]"))) {
        var clave = el.getAttribute("data-viaje");
        state.bus.abiertos[clave] = !state.bus.abiertos[clave];
        return pintarBus();
      }
      if ((el = t.closest("tr[data-base]"))) {
        state.dia.base = state.inf.base = el.getAttribute("data-base");     // "Todas las bases": vacío
        guardarBase(state.dia.base);
        location.hash = "#/dia/" + state.dia.fecha;
        window.scrollTo(0, 0);
        return;
      }
      if ((el = t.closest("tr[data-bus]"))) {
        location.hash = "#/bus/" + encodeURIComponent(el.getAttribute("data-bus")) + "/" + (el.getAttribute("data-fecha") || state.dia.fecha);
        return;
      }
      if ((el = t.closest("tr[data-dia]"))) {
        location.hash = "#/dia/" + el.getAttribute("data-dia");
      }
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && !$("hoja").hidden) return cerrarHoja();
      if (ev.key === "Enter" && ev.target.matches && ev.target.matches("tr.fila-link")) {
        ev.preventDefault();
        ev.target.click();
      }
    });
    document.addEventListener("submit", function (ev) {
      var form = ev.target;
      var cual = form.getAttribute && form.getAttribute("data-form");
      if (!cual) return;
      ev.preventDefault();
      if (cual === "viaje-manual") guardarManualViaje(form);
      else if (cual === "dia-manual") guardarManualDia(form);
      else if (cual === "fila-meter") meterAMano(form);
    });
    $("hojaCerrar").addEventListener("click", cerrarHoja);
    $("filaRecargar").addEventListener("click", function () { cargarFila(); });

    // La fila cambia a cada rato: mientras se ve, se vuelve a pedir cada 30 segundos.
    setInterval(function () {
      if (state.user && state.vista === "fila" && !document.hidden) cargarFila(true);
    }, 30 * 1000);

    // Las alarmas (GPS muerto, sin despacho) se revisan cada minuto en cualquier pestaña, y al volver a la ventana.
    setInterval(function () {
      if (state.user && !document.hidden) cargarAlarmas();
    }, ALARMA.CADA_MS);
    document.addEventListener("visibilitychange", function () {
      if (state.user && !document.hidden && Date.now() - (state.alarmas.bienEn || 0) > 20000) cargarAlarmas();
    });

    // El día de hoy se vuelve a pedir solo cada 2 minutos mientras se ve (en el Día o en Por base).
    setInterval(function () {
      if (state.user && (state.vista === "dia" || state.vista === "bases") && !document.hidden && state.dia.fecha === diaDeHoy() && !state.dia.cargando) cargarDia(true);
      if (state.user && state.vista === "conductores" && !document.hidden && state.con.fecha === diaDeHoy() && !state.con.cargando &&
          state.con.personas) cargarConductores(true);
      if (state.user && state.vista === "alistamiento" && !document.hidden && state.alist.fecha === diaDeHoy() && !state.alist.cargando &&
          state.alist.buses) cargarAlistamiento(true);
      if (state.user && state.vista === "preoperacional" && !document.hidden && state.preop.fecha === diaDeHoy() && !state.preop.cargando &&
          state.preop.datos) cargarPreop(true);
    }, cfg.REFRESCO_MS);

    client.auth.getSession().then(function (r) {
      var s = r && r.data && r.data.session;
      if (s) entrar(s.user); else mostrarEntrar();
    }, mostrarEntrar);
    client.auth.onAuthStateChange(function (evento) {
      if (evento === "SIGNED_OUT" && state.user) mostrarEntrar();
    });
  }

  iniciar();
})();
