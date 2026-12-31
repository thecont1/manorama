# Manorama generator: preliminary conformance questions

Draft only, not sent. Proposed recipient: conformance@c2pa.org.

Can an individual or sole proprietor apply as a C2PA generator product owner?
Who signs, what evidence of authority is required, and which legal name,
trading name, personal address or contact details would appear in the public
listing and certificate versus remaining private to the programme?

Manorama is a Mac gallery application. For an explicitly requested sharing
copy, it would open an unsigned JPEG, embed a watermark locally, construct
the claim and verify the final signed JPEG locally. Already-signed originals
are excluded. A separate service would validate the claim and assertion
boxes, request an ES256 signature from a non-exportable managed key and
obtain a trusted timestamp. The service would receive no photograph. These
are proposed controls, not a claim of conformance.

1. Is this a distributed generator, and what components must be evaluated?
2. For Level 1, would a non-exportable Secure Enclave installation key enrolled
   after sign-in plus a single-use challenge suffice? This identifies an
   enrolled installation, not an unmodified app. What additional evidence
   or attestation is required for Macs without App Attest support?
3. Can we assert specification 2.5, or should we use another version?
4. When the unsigned parent is recorded as opened, must JPEG also be declared
   and evidenced as a validated input? What samples and reports are needed?
