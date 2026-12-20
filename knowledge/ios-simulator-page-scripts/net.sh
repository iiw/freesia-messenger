#!/bin/sh
# net.sh off|on : cut the page's connections (each dials a closed port) or restore them
cd "$(dirname "$0")"
if [ "$1" = off ]; then J='c.WebSocket=new Proxy(globalThis.WebSocket,{construct(t,a){return new t("wss://127.0.0.1:9/")}});c.ws&&c.ws.close()'; else J='c.WebSocket=globalThis.WebSocket;window.dispatchEvent(new Event("online"))'; fi
python3 wi.py eval "(async()=>{const {running}=await import('/js/ui/main.js');let n=0;for(const c of running.app.client.boxes.conns.values()){$J;n++}return '$1 '+n+' '+[...running.app.client.boxes.conns.values()].map(c=>c.status)})()"
