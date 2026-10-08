/* Generate an ECDSA P-256 (ES256) VAPID keypair for Web Push, using WebCrypto.
   Output (stdout):
     VAPID_PUBLIC_KEY  base64url 65-byte uncompressed point (applicationServerKey)
     VAPID_PRIVATE_JWK JSON EC private JWK (store as a Cloudflare secret)
   Run: node tools/gen-vapid.mjs
*/
const b64url = (buf) => Buffer.from(buf).toString('base64url');

async function main() {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );

  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);

  const x = Buffer.from(pubJwk.x, 'base64url');
  const y = Buffer.from(pubJwk.y, 'base64url');
  const uncompressed = Buffer.concat([Buffer.from([4]), x, y]);

  console.log('VAPID_PUBLIC_KEY=' + b64url(uncompressed));
  console.log('VAPID_PRIVATE_JWK=' + JSON.stringify(privJwk));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
