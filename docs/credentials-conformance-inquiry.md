# Conformance inquiry — prepared email

Status: **prepared for the owner's review, not sent.** Recipient:
conformance@c2pa.org. The owner is a CAI member (membership approved
3 August 2026). Send verbatim or edit freely; nothing here commits the
project to anything. History: the four questions were drafted in December
2026; the membership confirmation and final email form are of 1 January
2027.

---

**Subject:** Generator conformance questions — individual CAI member,
macOS application with a remote signing service

Hello,

I am an individual developer and a CAI member (membership approved
3 August 2026), building Manorama, a Mac gallery application. Before
building its credential-signing architecture I would like to confirm
several points of conformance interpretation. Everything described below
is a proposed control, not a claim of conformance.

Context: for an explicitly requested sharing copy, Manorama would open an
unsigned JPEG on the owner's Mac, embed a watermark locally, construct
the claim, and verify the final signed JPEG locally. Already-signed
originals are excluded. A separate signing service would validate the
claim and assertion boxes, request an ES256 signature from a
non-exportable managed key, and obtain a trusted timestamp. The service
would receive no photograph — only the claim, the assertion boxes and
authentication material.

1. **Eligibility and listing.** As an individual / sole proprietor —
   already accepted as a CAI member — may I apply to the generator
   product conformance programme? Who signs, what evidence of authority
   is required, and which details (legal name, trading name, personal
   address, contact details) would appear in the public listing and the
   certificate, versus remaining private to the programme?

2. **Distributed generator evaluation.** Is the architecture described
   above a distributed generator, and which components must be evaluated —
   the Mac application, the signing service, or both?

3. **Level 1 attestation on macOS.** Level 1 requires the service to
   positively confirm that the caller is a valid instance of the
   application. Apple's documentation reports App Attest as unsupported
   on macOS. Would a non-exportable Secure Enclave installation key,
   enrolled after sign-in and answering a single-use challenge, suffice?
   This identifies an enrolled installation; it does not prove the
   application is unmodified. What additional evidence or attestation is
   required for Macs without App Attest support?

4. **Specification version and unsigned inputs.** Should we assert
   specification 2.5, or another version? When the unsigned parent is
   recorded as opened, must JPEG also be declared and evidenced as a
   validated input? What samples and reports are needed?

Thank you for your time — happy to provide further detail on any of the
points above.

Mahesh

---

## Why these four questions (internal note, not part of the email)

- **Q1** decides whether the programme is open to this project at all in
  its current form, and what the privacy cost of participation is —
  an individual's legal name and address are not a company's.
- **Q2** scopes the evaluation itself: the answer determines whether
  conformance evidence must be produced for one component or two.
- **Q3** is the architectural hinge. If Secure Enclave installation keys
  plus single-use challenges do not satisfy Level 1 on macOS, the
  attestation layer must be designed differently — and the execution
  plan forbids building it before this answer arrives.
- **Q4** fixes the specification target and the treatment of the
  pipeline's defining input: unsigned JPEGs.
