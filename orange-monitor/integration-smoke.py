#!/usr/bin/env python3
"""Local-only full-stack smoke; needs Python Playwright and local Chromium."""
from pathlib import Path
import os, sys, subprocess, time, urllib.request, json, socket
from playwright.sync_api import sync_playwright
root = Path(__file__).resolve().parent
out = root / 'delivery'; out.mkdir(exist_ok=True)
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
url = f'http://127.0.0.1:{port}'
env = dict(os.environ, ADMIN_PORT=str(port))
for key in list(env):
    if key.startswith('ADMIN_') and key != 'ADMIN_PORT': del env[key]
p = subprocess.Popen(['node', 'server.mjs', '--demo'], cwd=root/'server', env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
try:
    for _ in range(60):
        try:
            with urllib.request.urlopen(url+'/api/overview?window=24h', timeout=1) as r:
                assert r.status==200
                stat=json.load(r)
                assert stat['demo'] is True
                assert r.headers.get('Cache-Control') and 'no-store' in r.headers.get('Cache-Control')
            break
        except OSError:
            if p.poll() is not None: raise RuntimeError('Demo server stopped')
            time.sleep(.15)
    else: raise RuntimeError('Demo not ready')
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH','/usr/bin/chromium'), args=['--no-sandbox','--disable-dev-shm-usage'])
        for label,width,height in [('desktop',1440,1000),('iphone',390,844)]:
            ctx=chromium.new_context(viewport={'width':width,'height':height}, device_scale_factor=1, is_mobile=(label=='iphone'), has_touch=(label=='iphone'))
            page=ctx.new_page(); errors=[]; request_urls=[]
            page.on('pageerror',lambda e: errors.append(str(e)))
            page.on('request',lambda r: request_urls.append(r.url))
            page.goto(url, wait_until='networkidle')
            page.locator('#demoBanner').wait_for(state='visible',timeout=8000)
            page.locator('#content').wait_for(state='visible',timeout=8000)
            assert 'Учебный режим' in page.locator('#demoBanner').inner_text()
            assert page.locator('#pageTitle').inner_text()=='Обзор'
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), f'{label} overflow overview'
            page.screenshot(path=str(out/f'CleverVet-admin-{label}.png'),full_page=False)
            for nav in ['clients','traffic','denials','system','events','overview']:
                page.locator(f'[data-section="{nav}"]').click()
                page.locator('#content').wait_for(state='visible')
                assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), f'{label} overflow {nav}'
                if label=='desktop' and nav!='overview': page.screenshot(path=str(out/f'CleverVet-admin-{nav}.png'),full_page=False)
            page.locator('#windowSelect').select_option('1h');page.wait_for_timeout(450)
            assert page.locator('#content').is_visible()
            page.locator('#refresh').click();page.wait_for_timeout(450)
            assert not errors, (label,errors)
            assert all(x.startswith(url+'/') for x in request_urls), (label,request_urls)
            print(f'{label}: six sections, 1h selector, refresh, viewport, demo label, no external requests and no JS errors: PASS')
            ctx.close()
        chromium.close()
    print('Full stack demo integration: PASS')
finally:
    p.terminate()
    try: output=p.communicate(timeout=5)[0]
    except subprocess.TimeoutExpired: p.kill();output=p.communicate()[0]
    print(output.strip())
