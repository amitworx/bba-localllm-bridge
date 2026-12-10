import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { needsConsent, validateEndpoint } from '../protocol/endpoints';

test('loopback endpoints are local', () => {
  for (const url of ['http://127.0.0.1:11434', 'http://localhost:1234/', 'http://[::1]:11434', 'http://127.5.0.1:80']) {
    assert.equal(validateEndpoint(url).kind, 'local', url);
  }
});

test('private network and .local hosts are classified as private', () => {
  for (const url of ['http://192.168.1.20:11434', 'http://10.0.0.5:1234', 'http://172.20.1.1:1234', 'http://gpu-box.local:11434']) {
    assert.equal(validateEndpoint(url).kind, 'private', url);
  }
});

test('anything else is remote', () => {
  for (const url of ['https://api.example.com', 'http://8.8.8.8:11434', 'http://172.32.0.1', 'http://localhost.evil.com']) {
    assert.equal(validateEndpoint(url).kind, 'remote', url);
  }
});

test('the base URL is normalised to origin plus path without trailing slash', () => {
  assert.equal(validateEndpoint('http://127.0.0.1:1234/').baseUrl, 'http://127.0.0.1:1234');
  assert.equal(validateEndpoint('  http://host.local:8080/ollama/ ').baseUrl, 'http://host.local:8080/ollama');
  assert.equal(validateEndpoint('http://127.0.0.1:1234').origin, 'http://127.0.0.1:1234');
});

test('invalid endpoints are rejected with a clear message', () => {
  for (const url of ['', 'not a url', 'ftp://127.0.0.1', 'file:///etc/passwd', 'javascript:alert(1)']) {
    assert.throws(() => validateEndpoint(url), /must be an http\(s\) URL|Invalid/, url);
  }
});

test('credentials, query strings and fragments in the URL are rejected', () => {
  assert.throws(() => validateEndpoint('http://user:pass@127.0.0.1:1234'), /credentials/);
  assert.throws(() => validateEndpoint('http://127.0.0.1:1234/?x=1'), /query/);
  assert.throws(() => validateEndpoint('http://127.0.0.1:1234/#frag'), /query/);
});

test('only non-local endpoints that the user has not approved need consent', () => {
  const approved = ['http://192.168.1.20:11434'];
  assert.equal(needsConsent(validateEndpoint('http://127.0.0.1:11434'), approved), false);
  assert.equal(needsConsent(validateEndpoint('http://192.168.1.20:11434/'), approved), false);
  assert.equal(needsConsent(validateEndpoint('http://192.168.1.21:11434'), approved), true);
  assert.equal(needsConsent(validateEndpoint('https://api.example.com'), approved), true);
});
