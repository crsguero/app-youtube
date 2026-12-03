# App YouTube

Avisa de los vídeos nuevos de los canales que se siguen y lleva la lista de
los terminados. Tres archivos: `index.html`, `styles.css` y `app.js` (sin
dependencias salvo Firebase). Los vídeos se ven en YouTube: la app no tiene
reproductor propio.

## QA
No usar herramientas de preview (screenshot, snapshot, eval, DOM inspection) para verificar cambios.
La usuaria hace el QA manualmente. Tras implementar, informar de los cambios y esperar.

## Secciones (rail; en móvil, barra inferior)

Son tres: Novedades (la de por defecto), Canales y Ajustes. Hubo una cuarta,
**A medias**, con un reproductor propio que apuntaba el minuto: se quitó, y con
ella el reproductor y el modal de añadir vídeo. Si en `localStorage` quedaba
`yt-seccion = 'medias'`, se abre Novedades (`SECTIONS`).

- **Novedades**: pestañas *Vlogs*, *Podcasts*, *Sin categoría* (solo si tiene
  algo) y *Terminados* (`novedadesTab`, solo en memoria; empieza en Vlogs).
  La categoría se lee del canal (`feedCategory`), así que cambiarla mueve sus
  novedades de pestaña. "Descartar todas" solo afecta a la pestaña abierta.
  - *Podcasts / Vlogs / Sin categoría*: vídeos de los últimos 14 días de los canales seguidos que aún
    no se han visto ni descartado, en una sola lista del más reciente al más
    antiguo; cada uno dice su antigüedad ("Hace dos días", `feedAge`). Badge con el número en
    el rail y en el título de la pestaña del navegador. La miniatura y el
    título abren el vídeo en YouTube (`thumbHtml`, `titleHtml`). Acciones de
    cada fila: abrir en YouTube, marcar como terminado (`markFeedDone`: crea
    la entrada en `videos` y pasa la novedad a `visto`) y descartar.
  - *Terminados* (`renderTerminados`): todos los vídeos con `status:
    'terminado'` (vengan o no de un canal), del más reciente al más antiguo.
    Acciones: abrir en YouTube (desde el principio) o quitar. Aquí no salen "Descartar todas" ni
    la línea de "Comprobado hace…".
- **Canales**: se añaden a mano pegando enlace, `@nombre`, ID `UC…`, `/user/…`
  o un enlace de vídeo (coge su canal). Lo demás va por `search` (100 de cupo).
  Al añadirlo hay que elegir categoría, **Podcast** o **Vlog** (`CATEGORIES`,
  obligatoria en el formulario). Se cambia desde el selector de cada fila; los
  canales anteriores a esto no tienen categoría hasta que se les pone. La
  categoría decide en qué pestaña de Novedades salen sus vídeos.
- **Ajustes**: clave de la YouTube Data API v3, "Ocultar Shorts y directos",
  cerrar sesión.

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
| `youtube/videos/<videoId>` | Vídeos terminados: `id, title, channelTitle, channelId, duration, position, status ('terminado'), addedAt, updatedAt`. Los que quedaran con `status: 'medias'` de la época de A medias siguen ahí, pero no se ven en ningún sitio. |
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
- **En local**: mejor servirla que abrir el `index.html` con doble clic (con
  `file://`, si la clave de YouTube está limitada a sitios web, la API la
  rechaza). Desde la carpeta:

  ```
  python3 -m http.server 8010
  ```

  y abrir `http://localhost:8010`. ⚠️ El 8000 no: lo usa el servidor local de
  App Tareas, y en esa dirección se vería App Tareas.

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
