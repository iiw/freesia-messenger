#!/bin/sh
# paste.sh FILE : puts FILE's text into the "Paste key" field, as a paste would, and drops the focus
cd "$(dirname "$0")"
K=$(python3 -c "import json,sys;print(json.dumps(open(sys.argv[1]).read().strip()))" "$1")
python3 wi.py eval "(()=>{const l=[...document.querySelectorAll('label')].find(x=>x.innerText.trim().startsWith('Paste key'));const f=l&&(l.control||l.parentElement.querySelector('input,textarea'));if(!f)return 'no field';f.value=$K;f.dispatchEvent(new Event('input',{bubbles:true}));f.blur();return 'ok '+f.value.length})()"
