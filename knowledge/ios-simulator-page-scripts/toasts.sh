#!/bin/sh
# toasts.sh arm|read : record every toast (variant, text) and the client's warning and error events (arm), print them (read)
cd "$(dirname "$0")"
if [ "$1" = arm ]; then J="(async()=>{const {running}=await import('/js/ui/main.js');window.__t=[];if(!window.__o){window.__o=window.ot.toast;window.ot.toast=function(m,a,b){window.__t.push(['toast',Math.round(performance.now()/1000),b?.variant||'',String(m)]);return window.__o.call(this,m,a,b)};running.app.client.on('warning',w=>window.__t.push(['warning',Math.round(performance.now()/1000),w.code,w.cause||'',!!w.retried]));running.app.client.on('error',w=>window.__t.push(['error',Math.round(performance.now()/1000),w.code||'',w.message||'']))}return 'armed'})()"; else J="JSON.stringify(window.__t)"; fi
python3 wi.py eval "$J"
