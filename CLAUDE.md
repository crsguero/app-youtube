# App YouTube

Lleva los vídeos de YouTube que se han quedado a medias y avisa de los vídeos
nuevos de los canales que se siguen. Tres archivos: `index.html`, `styles.css`
y `app.js` (sin dependencias salvo Firebase y la IFrame API de YouTube).

## QA
No usar herramientas de preview (screenshot, snapshot, eval, DOM inspection) para verificar cambios.
La usuaria hace el QA manualmente. Tras implementar, informar de los cambios y esperar.

## Secciones (rail; en móvil, barra inferior)

- **A medias**: una sola lista, sin pestañas (`renderMedias`). Cada fila:
  miniatura con barra de progreso, minuto guardado y lo que queda. Acciones:
  cambiar minuto (modal), abrir en YouTube en ese minuto (`&t=`), marcar como
  terminado (pasa a Novedades → Terminados). "Añadir vídeo" pide enlace +
  minuto (si el enlace trae `?t=`, rellena el minuto).
- **Novedades**: pestañas *Vlogs*, *Podcasts*, *Sin categoría* (solo si tiene
  algo) y *Terminados* (`novedadesTab`, solo en memoria; empieza en Vlogs).
  La categoría se lee del canal (`feedCategory`), así que cambiarla mueve sus
  novedades de pestaña. "Descartar todas" solo afecta a la pestaña abierta.
  - *Podcasts / Vlogs / Sin categoría*: vídeos de los últimos 14 días de los canales seguidos que aún
    no se han visto ni descartado, en una sola lista del más reciente al más
    antiguo; cada uno dice su antigüedad ("Hace dos días", `feedAge`). Badge con el número en
    el rail y en el título de la pestaña del navegador. Acciones de cada fila:
    ver, abrir en YouTube, marcar como terminado sin verlo aquí (`markFeedDone`: crea la entrada
    en `videos` y pasa la novedad a `visto`) y descartar.
  - *Terminados* (`renderTerminados`): todos los vídeos con `status:
    'terminado'` (vengan o no de un canal), del más reciente al más antiguo.
    Acciones: abrir en YouTube (desde el principio), volver a A medias o quitar. Aquí no salen "Descartar todas" ni
    la línea de "Comprobado hace…".
- **Canales**: se añaden a mano pegando enlace, `@nombre`, ID `UC…`, `/user/…`
  o un enlace de vídeo (coge su canal). Lo demás va por `search` (100 de cupo).
  Al añadirlo hay que elegir categoría, **Podcast** o **Vlog** (`CATEGORIES`,
  obligatoria en el formulario). Se cambia desde el selector de cada fila; los
  canales anteriores a esto no tienen categoría hasta que se les pone. La
  categoría decide en qué pestaña de Novedades salen sus vídeos.
- **Ajustes**: clave de la YouTube Data API v3, "Ocultar Shorts y directos",
  cerrar sesión.

## Reproductor y minuto guardado

YouTube no deja leer el progreso de la cuenta, así que el minuto solo se guarda
solo si el vídeo se ve **dentro de la app** (`openPlayer`, IFrame API). Cada 5 s
(y al pausar, terminar, cerrar o salir de la pestaña) `savePosition` guarda
`position`/`duration`. Menos de 5 s vistos no crea entrada. Al llegar al 95 %
(`DONE_RATIO`) pasa a `terminado`. Al reabrir, empieza 3 s antes del minuto
guardado (o desde 0 si estaba terminado). Abrir una novedad y verla la saca de
Novedades (`feed/<id>/state = 'visto'`).

La IFrame API no funciona abriendo el `index.html` con `file://`: hay que
servirla (la versión online o `python3 -m http.server`; ver "Abrir la
aplicación").

## Novedades (`refreshFeed`)

Por canal: `playlistItems` (10 últimos) de la lista `UULF…` (solo vídeos
largos, sin Shorts ni directos; truco no documentado) si "Ocultar Shorts" está
activo, y si da 404, la `UU…` normal. Luego `videos` en tandas de 50 para la
duración y `liveBroadcastContent` (con el filtro activo, se descarta además lo
de ≤ 60 s y los directos). Cupo: ~1 unidad por canal + 1 por cada 50 vídeos;
el gratuito es de 10.000/día.

Se actualiza sola al tener la nube cargada, al volver a la pestaña y cada
5 min se mira si han pasado 30 (`AUTO_REFRESH`) desde `settings/lastRefresh`.
Lo descartado se queda en `feed` con `state: 'descartado'` hasta que cumple 30
días (`FEED_PRUNE`), para no volver a entrar.

## Almacenamiento

- **Firebase Realtime Database**, proyecto `app-tareas-f38e5` (mismas cuentas
  que el resto de apps), raíz `youtube`:

| Ruta | Contenido |
| --- | --- |
| `youtube/videos/<videoId>` | `id, title, channelTitle, channelId, duration, position, status ('medias'\|'terminado'), addedAt, updatedAt` |
| `youtube/channels/<channelId>` | `id, title, handle, thumb, uploads, category ('podcast'\|'vlog'), addedAt` |
| `youtube/feed/<videoId>` | `id, title, channelId, channelTitle, publishedAt, duration, live, state ('nuevo'\|'visto'\|'descartado'), addedAt` |
| `youtube/settings` | `apiKey, hideShorts, lastRefresh` |

- **IndexedDB** `appYoutube` (store `kv`), tres claves:
  - `state`: copia de todo, para pintar al abrir sin esperar a la nube.
  - `pendientes`: cambios que la nube aún no ha confirmado (`ruta → { v, n }`).
  - `cloudSynced`: este dispositivo ya sincronizó alguna vez.
- `localStorage` `yt-seccion`: sección abierta (solo en ese dispositivo).

### Sincronización entre dispositivos

La misma lógica que App Estilo y App recordatorios (y la cola de App
alimentación):

- `startApp()` corre tras el login: lee IndexedDB (`state`, `pendientes`,
  `cloudSynced`) → pinta → `startCloudSync()`. ⚠️ El orden importa: al revés, el
  primer snapshot se llevaría por delante lo guardado en el aparato.
- **Primera conexión** (`onCloudValue`, primer snapshot de la sesión): si este
  dispositivo nunca ha sincronizado (`cloudSynced`), la nube no tiene vídeos,
  canales ni novedades y aquí sí, se sube lo de aquí en vez de borrarlo (los
  `settings` solo si la nube no tiene). Solo un dispositivo que nunca ha
  sincronizado puede sembrar la nube, así que vaciar algo en uno no lo resucita
  desde otro.
- **Escrituras**: todo va por `patch({ 'ruta': valor })`: cambia el estado
  local, lo mete en la cola (`addPending`), repinta y manda un `update()` solo
  con las rutas tocadas (`null` borra). ⚠️ Nunca el nodo entero. Si en la cola
  ya hay una ruta padre, el cambio se funde en ella: Firebase no admite padre e
  hija en el mismo `update()`.
- **Cola** (`pendientes`): una ruta sale de la cola cuando la nube confirma
  ese envío (`n`). Lo pendiente se superpone a cada snapshot (`applyCloud`, lo
  local manda) y se reenvía (`flushPending`) con el primer snapshot y cada vez
  que vuelve la conexión (`.info/connected`), aunque la app se cerrara sin red.
- **Aviso** (`#sync-note`, `updateSyncUI`): solo sale si hay algo que contar:
  error al sincronizar (en rojo; un `PERMISSION_DENIED` se traduce a "revisa
  las reglas de Firebase") o más de 4 s sin conexión. El estado completo está
  siempre en Ajustes › Sesión (`#sync-status`).

## Abrir la aplicación

- **Online** (ordenador, móvil y tablet): https://crsguero.github.io/app-youtube/
- **En local**: por el reproductor de YouTube no vale abrir el `index.html` con
  doble clic. Desde la carpeta:

  ```
  python3 -m http.server 8000
  ```

  y abrir `http://localhost:8000`.

En ambos casos se entra con email y contraseña (las mismas cuentas que el resto
de apps). Local y online comparten la misma base de datos en la nube, así que
los datos son los mismos en todos los dispositivos. Para ver un cambio en
local, basta con recargar la pestaña.

## Subir un cambio a la versión online

```
cd "/Users/cristinaguerra/Library/CloudStorage/OneDrive-Personal/03 Archivador/02 Personal/04 Espacio digital/Mis aplicaciones/App YouTube"
git add .
git commit -m "Cambios varios"
git push
```

El repositorio es <https://github.com/crsguero/app-youtube> (público, para
GitHub Pages). La clave de YouTube no está en el código sino en Firebase
(`youtube/settings/apiKey`), así que no se publica.
