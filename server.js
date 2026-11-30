import express from 'express';
import * as cheerio from 'cheerio';

import cors from 'cors';
import fetch from 'node-fetch';

const app = express();
const port = Number(process.env.PORT) || 3000;

app.use(cors());

// Keep one compact access record per API request. Query strings and client IPs
// are omitted so searches and connection details aren't copied into logs.
app.use('/api', (req, res, next) => {
  const startedAt = Date.now();
  res.on('finish', () => {
    const record = {
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
    };
    const line = JSON.stringify(record);
    if (res.statusCode >= 500) console.error('[api-request-failed]', line);
    else if (res.statusCode >= 400) console.warn('[api-request-warning]', line);
    else console.info('[api-request]', line);
  });
  next();
});

// Browser-only failures (React routes, lazy imports, uncaught errors) are
// reported here so they appear in PM2 logs alongside server errors.
const clientErrorCounts = new Map();
app.post('/api/client-errors', express.json({ limit: '8kb' }), (req, res) => {
  const origin = req.get('origin');
  let originHost;
  try {
    originHost = origin ? new URL(origin).host : undefined;
  } catch {
    return res.sendStatus(403);
  }
  if (originHost && originHost !== req.get('host')) {
    return res.sendStatus(403);
  }
  const {
    id,
    time,
    kind,
    version,
    path,
    name,
    message,
    stack,
    context,
  } = req.body ?? {};
  if (
    !['route', 'window', 'promise', 'preload', 'api', 'storage'].includes(kind) ||
    typeof message !== 'string' || !message || message.length > 1000 ||
    typeof path !== 'string' || !path.startsWith('/') || path.length > 300
  ) {
    return res.sendStatus(400);
  }
  const client = req.ip;
  const now = Date.now();
  const count = clientErrorCounts.get(client) ?? { start: now, total: 0 };
  if (now - count.start > 60_000) {
    count.start = now;
    count.total = 0;
  }
  if (++count.total > 20) return res.sendStatus(429);
  clientErrorCounts.set(client, count);
  if (clientErrorCounts.size > 1000) clientErrorCounts.clear();

  const safeContext =
    context && typeof context === 'object' && !Array.isArray(context)
      ? Object.fromEntries(
          Object.entries(context)
            .filter(
              ([key, value]) =>
                /^[a-zA-Z]+$/.test(key) &&
                (typeof value === 'string' ||
                  typeof value === 'number' ||
                  value === null),
            )
            .slice(0, 10)
            .map(([key, value]) => [
              key,
              typeof value === 'string' ? value.slice(0, 200) : value,
            ]),
        )
      : undefined;
  console.error('[client-error]', JSON.stringify({
    id: typeof id === 'string' ? id.slice(0, 100) : '',
    time: typeof time === 'string' ? time.slice(0, 40) : '',
    kind,
    version: typeof version === 'string' ? version.slice(0, 100) : '',
    path,
    name: typeof name === 'string' ? name.slice(0, 80) : '',
    message,
    stack: typeof stack === 'string' ? stack.slice(0, 3000) : '',
    context: safeContext,
  }));
  return res.sendStatus(204);
});

const getSanitizedIframeHtml = (doc) => {
  const $ = cheerio.load(doc);
  $('script').remove();

  const $iframe = $('iframe').first();
  const iframeElement = $iframe.get(0);

  if (!iframeElement?.attribs) {
    return null;
  }

  iframeElement.attribs = Object.fromEntries(
    Object.entries(iframeElement.attribs).filter(
      ([key]) => !key.startsWith('on')
    )
  );

  return $.html($iframe);
};

app.get('/api/video/wakeup', (_req, res) => {
  res.json({ ok: true });
});

// Server 10: equivalent of SuperEmbed's se_player.php resolver, implemented
// in Node so it can run behind this project's Nginx + Express deployment.
app.get('/api/video/multiembed', async (req, res) => {
  const { video_id, tmdb = '1', s, e } = req.query;
  const validId = typeof video_id === 'string' && /^[a-zA-Z0-9]+$/.test(video_id);
  const validEpisodeParams =
    (s === undefined || (typeof s === 'string' && /^\d+$/.test(s))) &&
    (e === undefined || (typeof e === 'string' && /^\d+$/.test(e)));

  if (!validId || !validEpisodeParams || !['0', '1'].includes(String(tmdb))) {
    return res.status(400).send('Invalid MultiEmbed request');
  }

  const resolverUrl = new URL('https://getsuperembed.link/');
  resolverUrl.search = new URLSearchParams({
    video_id,
    tmdb: String(tmdb),
    season: s ?? '0',
    episode: e ?? '0',
    player_font: 'Poppins',
    player_bg_color: '000000',
    player_font_color: 'ffffff',
    player_primary_color: '34cfeb',
    player_secondary_color: '6900e0',
    player_loader: '1',
    preferred_server: '0',
    player_sources_toggle_type: '2',
  }).toString();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);

  try {
    const response = await fetch(resolverUrl.href, { signal: controller.signal });
    const playerUrl = (await response.text()).trim();
    const parsedPlayerUrl = new URL(playerUrl);

    if (!response.ok || parsedPlayerUrl.protocol !== 'https:') {
      return res.status(502).send('MultiEmbed player is unavailable');
    }

    return res.redirect(302, parsedPlayerUrl.href);
  } catch (err) {
    console.error('[video-resolver-failed]', JSON.stringify({
      route: '/api/video/multiembed',
      error: {
        name: err instanceof Error ? err.name : 'UnknownError',
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      },
    }));
    return res.status(502).send('MultiEmbed player is unavailable');
  } finally {
    clearTimeout(timeout);
  }
});

app.get(
  '/api/video/tv/:series_id/:season_number/:episode_number',
  async (req, res) => {
    const { series_id, season_number, episode_number } = req.params;
    try {
      const response = await fetch(
        `https://vidsrc.xyz/embed/tv/${series_id}/${season_number}-${episode_number}`,
        {
          method: 'GET',
        }
      );
      const doc = await response.text();
      const iframe = getSanitizedIframeHtml(doc);

      if (iframe) {
        res.send(`
              ${iframe}
     `);
      } else {
        res.status(404).json({ error: 'Iframe not found' });
      }
    } catch (err) {
      console.error('[video-fetch-failed]', JSON.stringify({
        route: '/api/video/tv/:series_id/:season_number/:episode_number',
        seriesId: series_id,
        season: season_number,
        episode: episode_number,
        error: {
          name: err instanceof Error ? err.name : 'UnknownError',
          message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        },
      }));
      res.status(500).json({ error: err.message });
    }
  }
);

// app.get("/api/video/movie/:movie_id", async (req, res) => {
//   const { movie_id } = req.params;
//   console.log(movie_id);
//   try {
//     const response = await fetch(`https://vidsrc.xyz/embed/movie/${movie_id}`, {
//       method: "GET",
//     });
//     const doc = await response.text();
//     const $ = cheerio.load(doc);
//     const iframe = $("iframe").first().prop("outerHTML");
//     const servers = $('.servers').html()
//     console.log(servers);

//     if (iframe) {
//       res.send(`<!DOCTYPE html>
//             <html>
//             <head>
//             <title>Movie</title>
//             <meta http-equiv="Content-Type" content="text/html; charset=UTF-8"/>
//             <meta name="viewport" content="width=device-width, initial-scale=1">
//             <link rel="stylesheet" href="//cdnjs.cloudflare.com/ajax/libs/font-awesome/5.12.0-2/css/all.min.css" integrity="" crossorigin="anonymous"/>
// <link rel="stylesheet" href="/style.css?t=1710289820"/>

//             <style>
//                 body {
//                     margin: 0;
//                     padding: 0;
//                     display: flex;
//                     height: 100vh;
//                     width: 100vw;
//                     justify-content: center;
//                     align-items: center;
//                     height: 100vh;
//                     background-color: #000;
//                 }
//                 iframe {
//                     border: none;
//                     width: 100%;
//                     height: 100%;
//                 }
//             </style>
//         </head>
//         <body>
//             ${iframe}
//             <div class="servers" style="display: none;" >
//             ${servers}
//         </div>
//             <script src="//cdnjs.cloudflare.com/ajax/libs/jquery/3.5.1/jquery.min.js"></script>
// <script src="//cdnjs.cloudflare.com/ajax/libs/blueimp-md5/2.16.0/js/md5.min.js" integrity="" crossorigin="anonymous"></script>
// <script src="https://cdnjs.cloudflare.com/ajax/libs/js-cookie/3.0.5/js.cookie.min.js"></script>
// <script src="https://cdnjs.cloudflare.com/ajax/libs/jquery-cookie/1.4.1/jquery.cookie.min.js" integrity="sha512-3j3VU6WC5rPQB4Ld1jnLV7Kd5xr+cq9avvhwqzbH/taCRNURoeEpoPBK9pDyeukwSxwRPJ8fDgvYXd6SkaZ2TA==" crossorigin="anonymous" referrerpolicy="no-referrer"></script>

// <script>
//  $(document).ready(function(){
//         console.log("ready");
//         $(".servers").show();

//         if(window.frameElement === null){
//             $("#top_buttons_parent").show();
//         }else{
//             var ref = window.frameElement.getAttribute('data-ref');
//             if(ref != null){
//                 $(".servers").css("left","100px")

//                 if(ref.length > 3){
//                     $.get("/is_vip_str.php?ref="+encodeURIComponent(ref), function(data, status){
//                         if(data == "1"){
//                             $("#top_buttons_parent").hide();
//                         }else{
//                             $("#top_buttons_parent").show();
//                         }
//                     });
//                 }else{
//                     $("#top_buttons_parent").show();
//                 }
//             }else{
//                 $("#top_buttons_parent").show();
//             }
//         }
//     });

//     $(document).ready(function() {
//     $(".button_content #content").on('click', '.close', function(){
//         $(this).parent().parent().fadeOut("fast");
//     });
//     $("#sources #list .source").click(function() {
//         $("#the_frame").removeAttr("style");

//         if ($(this).find("#name").html() != "VidSrc PRO") {
//             $("#top_buttons #cc").addClass("button_inactive");
//         } else {
//             $("#top_buttons #cc").removeClass("button_inactive");
//         }

//         $("#the_frame").html("");
//         $('<iframe>', {
//             src: "//edgedeliverynetwork.com/rcp/" + $(this).data("hash"),
//             frameborder: 0,
//             scrolling: 'no',
//             allowfullscreen: 'yes',
//             height: '100%',
//             width: '100%'
//         }).appendTo('#the_frame');
//         $("#sources #list .active_source").removeClass("active_source");
//         $(this).addClass("active_source");
//         $("#sources").hide();
//         $("#player_iframe").on("load", function () {
//             $("#the_frame").attr("style","background-image: none;");
//         });
//     });

//     $(".servers .serversList .server").click(function() {
//         $("#the_frame").html("");
//         $('<iframe>', {
//             src: "//edgedeliverynetwork.com/rcp/" + $(this).data("hash"),
//             frameborder: 0,
//             scrolling: 'no',
//             allowfullscreen: 'yes',
//             height: '100%',
//             width: '100%'
//         }).appendTo('#the_frame');
//         $(".servers .serversList").hide();
//         $("#player_iframe").on("load", function () {
//             $("#the_frame").attr("style","background-image: none;");
//         });
//     });

//     $(".servers .serversToggle").click(function() {
//         $(".servers .serversList").toggle();
//     });

//     $("#top_buttons #source").click(function() {
//         $("#sources").fadeIn("fast");
//     });
//     $("#top_buttons #cc").click(function() {
//         $("#subtitles").fadeIn("fast");
//     });
// });
// $(document).mouseup(function(e) {
//     if ($('.button_content #content').is(':visible')) {
//         var container = $(".button_content #content");
//         if (!container.is(e.target) && container.has(e.target).length === 0) {
//             $(".button_content").fadeOut("fast");
//         }
//     }
// });
//     </script>
//         </body>
//         </html>`);
//     } else {
//       res.status(404).json({ error: "Iframe not found" });
//     }
//   } catch (err) {
//     console.log(err);
//     res.status(500).json({ error: "Something went wrong" });
//   }
// });

app.get('/api/video/movie/:movie_id', async (req, res) => {
  const { movie_id } = req.params;
  let doc;
  try {
    try {
      const response = await fetch(
        `https://vidsrc.xyz/embed/movie/${movie_id}`,
        {
          method: 'GET',
      }
      );
      doc = await response.text();
    } catch (err) {
      console.error('[video-fetch-failed]', JSON.stringify({
        route: '/api/video/movie/:movie_id',
        movieId: movie_id,
        error: {
          name: err instanceof Error ? err.name : 'UnknownError',
          message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        },
      }));
      res.status(502).json({ error: 'Unable to fetch movie embed' });
      return;
    }

    const iframe = getSanitizedIframeHtml(doc);

    if (iframe) {
      res.send(`
            ${iframe}   
`);
    } else {
      res.status(404).json({ error: 'Iframe not found' });
    }
  } catch (err) {
    console.error('[video-route-failed]', JSON.stringify({
      route: '/api/video/movie/:movie_id',
      movieId: movie_id,
      error: {
        name: err instanceof Error ? err.name : 'UnknownError',
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      },
    }));
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// app.get("/api/video/movie/:movie_id", async (req, res) => {
//   const { movie_id } = req.params;
//   try {
//     // First get the page with the iframe
//     const response = await fetch(`https://vidsrc.xyz/embed/movie/${movie_id}`);
//     const doc = await response.text();
//     const $ = cheerio.load(doc);

//     // Extract the iframe src URL
//     const iframeSrc = $("iframe").first().attr("src");

//     if (iframeSrc) {
//       // Send a page that directly embeds this src, not the original iframe
//       res.send(`<!DOCTYPE html>
//         <html>
//         <head>
//             <title>Movie</title>
//             <meta http-equiv="Content-Type" content="text/html; charset=UTF-8"/>
//             <meta name="viewport" content="width=device-width, initial-scale=1">
//             <script src="//cdnjs.cloudflare.com/ajax/libs/jquery/3.5.1/jquery.min.js"></script>
//             <style>
//                 body {
//                     margin: 0;
//                     padding: 0;
//                     display: flex;
//                     height: 100vh;
//                     width: 100vw;
//                     justify-content: center;
//                     align-items: center;
//                     background-color: #000;
//                 }
//                 iframe {
//                     border: none;
//                     width: 100%;
//                     height: 100%;
//                 }
//             </style>
//         </head>
//         <body>
//             <iframe src="${iframeSrc}"
//  frameborder="0" scrolling="no" allowfullscreen="yes"></iframe>
//         </body>
//         </html>`);
//     } else {
//       res.status(404).json({ error: "Iframe source not found" });
//     }
//   } catch (err) {
//     console.log(err);
//     res.status(500).json({ error: "Something went wrong" });
//   }
// });

app.use((err, req, res, _next) => {
  console.error('[api-unhandled-error]', JSON.stringify({
    method: req.method,
    path: req.path,
    error: {
      name: err instanceof Error ? err.name : 'UnknownError',
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    },
  }));
  if (res.headersSent) return;
  return res.status(500).json({ error: 'Internal server error' });
});

app.listen(port, () => {
  console.info('[server-started]', JSON.stringify({ port, environment: process.env.NODE_ENV ?? 'development' }));
});
