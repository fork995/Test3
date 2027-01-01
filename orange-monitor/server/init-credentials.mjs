import { makeCredential } from './auth.mjs';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';

const filePath = process.argv[2];
if (!filePath || process.argv.length !== 3 || !process.stdin.isTTY) {
  console.error('Usage: node init-credentials.mjs /protected/path/credential.json (interactive TTY only)');
  process.exit(1);
}
function ask(prompt) {
  return new Promise((resolve,reject) => {
    process.stdout.write(prompt);
    let text='';
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    function finish(err,val) {
      process.stdin.off('data',onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\n');
      err ? reject(err) : resolve(val);
    }
    function onData(chunk) {
      for (const ch of chunk) {
        if(ch==='\u0003') return finish(new Error('Cancelled'));
        if(ch==='\r' || ch==='\n') return finish(null,text);
        if(ch==='\u007f' || ch==='\b') {text=Array.from(text).slice(0,-1).join('');continue;}
        if(ch>=' ' && Buffer.byteLength(text+ch)<=256) text+=ch;
      }
    }
    process.stdin.on('data',onData);
  });
}
try {
  const pw=await ask('Новый уникальный пароль (16+ символов, не отображается): ');
  const confirm=await ask('Повторите пароль: ');
  if(pw!==confirm) throw new Error('Passwords do not match');
  const credential=await makeCredential(pw);
  const file=await open(filePath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try {await file.writeFile(JSON.stringify(credential)+'\n');await file.sync();} finally {await file.close();}
  console.log('Файл хеша пароля создан с правами 0600. Назначьте владельцем непривилегированного пользователя админки. Не публикуйте файл.');
} catch(err) {console.error(err.code==='EEXIST'?'Credential exists; refusing overwrite.':String(err.message));process.exitCode=1;}
