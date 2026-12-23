# Authentication Middleware (SEP-10 + JWT)

FlowFi API uses the Stellar SEP-10 challenge flow to authenticate wallets, then issues a JWT for subsequent API requests.

## Overview

Authentication is performed in two phases:

1. Client requests a challenge from `/v1/auth/challenge`
2. Client signs the challenge transaction and submits it to `/v1/auth/verify`
3. Server verifies the nonce and returns a JWT
4. Client uses `Authorization: Bearer <JWT>` for authenticated endpoints

This simplifies clients and standardizes authentication across all protected routes.

## Using the Middleware

### Protected Routes

Apply `requireAuth` to any route that requires authentication:

```typescript
import { requireAuth } from '../middleware/auth.js';
import { Router } from 'express';

const router = Router();

// Protected endpoint
router.get('/me', requireAuth, getCurrentUser);
```

### Optional Authentication

Use `optionalAuthMiddleware` for routes where authentication is optional:

```typescript
import { optionalAuthMiddleware } from '../middleware/auth.middleware.js';

router.get('/streams', optionalAuthMiddleware, getStreams);
```

## Request Format

### Authorization Header

```
Authorization: Bearer <jwt>
```

### Example

```bash
curl -X GET http://localhost:3001/v1/users/me \
  -H "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
```

The bearer value is always the JWT returned by `POST /v1/auth/verify`, never a
signed transaction.

## Challenge Requirements

`POST /v1/auth/verify` accepts the signed challenge only when:

1. **Fresh challenge**: a challenge for `publicKey` was issued by `POST /v1/auth/challenge` less than 60 seconds ago. Each challenge can be used once.
2. **Source account**: the transaction source is `publicKey`.
3. **Nonce**: the first operation is a `manage_data` operation whose value is the challenge `nonce` (the hex string decoded to its 32 raw bytes).
4. **Signature**: the transaction carries a valid signature from `publicKey`.
5. **Network**: the envelope is signed for the configured network (`STELLAR_NETWORK`, testnet unless set to `mainnet`).

The transaction is never submitted to the network; it only proves control of the key.

## Example: Signing In (Client Side)

```javascript
import * as StellarSdk from '@stellar/stellar-sdk';

const API = 'http://localhost:3001';
const networkPassphrase = StellarSdk.Networks.TESTNET;

// In a real app the wallet (e.g. Freighter) signs; a Keypair is used here for brevity.
const keypair = StellarSdk.Keypair.fromSecret('S...');
const publicKey = keypair.publicKey();

// 1. Request a challenge nonce
const { nonce } = await fetch(`${API}/v1/auth/challenge`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ publicKey }),
}).then((r) => r.json());

// 2. Put the nonce in a manage_data operation and sign it.
//    The sequence number is irrelevant because the transaction is never submitted.
const challengeTx = new StellarSdk.TransactionBuilder(
  new StellarSdk.Account(publicKey, '0'),
  { fee: StellarSdk.BASE_FEE, networkPassphrase },
)
  .addOperation(
    StellarSdk.Operation.manageData({ name: 'auth', value: Buffer.from(nonce, 'hex') }),
  )
  .setTimeout(60)
  .build();
challengeTx.sign(keypair);

// 3. Exchange the signed challenge for a JWT (valid for 1 hour)
const { token } = await fetch(`${API}/v1/auth/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ publicKey, signedTransaction: challengeTx.toXDR() }),
}).then((r) => r.json());

// 4. Call protected endpoints with the JWT
const me = await fetch(`${API}/v1/users/me`, {
  headers: { Authorization: `Bearer ${token}` },
});
```

## Error Responses

Every non-2xx response, including the two 401s below, uses the shared error envelope:

```json
{
  "error": {
    "code": "STRING_CODE",
    "message": "human readable text",
    "details": "optional; omitted when there is nothing to report"
  }
}
```

### 401 Unauthorized - Missing Token

```json
{
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Missing Bearer token"
  }
}
```

### 401 Unauthorized - Invalid or Expired Token

```json
{
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Invalid or expired token"
  }
}
```

`POST /v1/auth/verify` itself answers `401 UNAUTHORIZED` with one of
`Challenge expired or not found`, `Transaction source does not match publicKey`,
`Invalid challenge nonce in transaction`, `Invalid signature` or
`Invalid signed transaction`.

## Security Features

1. **Signature Verification**: Cryptographically verifies the challenge transaction was signed by the claimed public key
2. **Single-use, short-lived challenges**: Each nonce expires after 60 seconds and is deleted once verified, preventing replay
3. **Network Validation**: Ensures the challenge was signed for the configured Stellar network
4. **Short-lived sessions**: Issued JWTs expire after 1 hour
5. **No Password Storage**: No sensitive credentials stored on the server

## Configuration

### Environment Variables

```env
# Stellar Network (testnet or mainnet)
STELLAR_NETWORK=testnet

# For mainnet, use:
# STELLAR_NETWORK=mainnet
```

### Network Passphrases

- **Testnet**: `Test SDF Network ; September 2015`
- **Mainnet**: `Public Global Stellar Network ; September 2015`

## Independence from Database

Per issue #74 requirements, the middleware operates independently of the database:

- **User Exists**: Returns user data from database
- **User Missing**: Returns in-memory user object with `publicKey` and empty arrays
- **Never Blocks**: Authentication succeeds based solely on valid signature

Example in-memory response:

```json
{
  "publicKey": "GABC123...",
  "sentStreams": [],
  "receivedStreams": [],
  "inMemory": true
}
```

## TypeScript Types

### AuthUser

```typescript
interface AuthUser {
  publicKey: string;
  id?: string;
}
```

### AuthenticatedRequest

```typescript
interface AuthenticatedRequest extends Request {
  user: AuthUser;
}
```

### Usage in Controllers

```typescript
import type { AuthenticatedRequest } from '../types/auth.types.js';

export const getCurrentUser = async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const { publicKey } = authReq.user;

  // Use publicKey...
};
```

## Testing

Run the flow above against a local backend, or by hand:

```bash
# 1. Get a nonce
curl -X POST http://localhost:3001/v1/auth/challenge \
  -H "Content-Type: application/json" \
  -d '{"publicKey": "G..."}'

# 2. Sign a manage_data transaction carrying the nonce (see the example above),
#    then exchange it for a JWT
curl -X POST http://localhost:3001/v1/auth/verify \
  -H "Content-Type: application/json" \
  -d '{"publicKey": "G...", "signedTransaction": "<base64 signed envelope>"}'

# 3. Use the returned token
curl -X GET http://localhost:3001/v1/users/me \
  -H "Authorization: Bearer <token>"
```

## Related Documentation

- [Stellar SEP-10 Specification](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md)
- [Stellar SDK Documentation](https://stellar.github.io/js-stellar-sdk/)
- [Swagger API Docs](http://localhost:3001/api-docs)
