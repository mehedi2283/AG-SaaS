import { basePath } from "@/lib/base";
// The final email as the buyer will see it: the banner where it was placed, then the signature.
export function EmailPreview(props: {
  text: string;
  banners: { src: string; alt: string }[];
  position: "top" | "middle" | "bottom";
  signature: string;
  signatureImage?: string;
}) {
  const [subjectLine, ...rest] = props.text.split("\n");
  const hasSubject = subjectLine.toLowerCase().startsWith("subject:");
  const paragraphs = (hasSubject ? rest : [subjectLine, ...rest]).join("\n").trim().split(/\n\s*\n/);
  const images = props.banners.map((b) => (
    // eslint-disable-next-line @next/next/no-img-element -- a plain image, as it will appear in the email
    <img key={b.src} src={b.src.startsWith("/api/") ? basePath + b.src : b.src} alt={b.alt} />
  ));
  return (
    <div className="email-preview">
      {hasSubject && <strong>{subjectLine.replace(/^subject:\s*/i, "")}</strong>}
      {props.position === "top" && images}
      {paragraphs.map((p, i) => (
        <div key={i} style={{ whiteSpace: "pre-wrap" }}>
          {p}
          {i === 0 && props.position === "middle" && images.length > 0 && <div style={{ marginTop: 14 }}>{images}</div>}
        </div>
      ))}
      {props.position === "bottom" && images}
      {props.signature.trim() && (
        <div className="muted" style={{ whiteSpace: "pre-wrap" }}>
          {props.signature.trim()}
        </div>
      )}
      {props.signatureImage && (
        // eslint-disable-next-line @next/next/no-img-element -- preview the selected file at its email width
        <img src={props.signatureImage} alt="Signature" width={240} />
      )}
    </div>
  );
}
