//! QA-VELM, QA-7 (see `docs/embed/qa-velm.md`), cosmetic: a link card for an address whose host
//! is an IP literal is named after one octet.
//!
//! `provider_for` falls back to the registrable label, the label before the last dot, so
//! `http://127.0.0.1:8080/page` is named "0" and `http://192.168.1.20/` "1". Seen on a link card
//! filled in WKWebView (`web/tests/qa_wkwebview.mjs`, run `links`, which serves its page on
//! 127.0.0.1). Shared with the desktop: this is `vellum-link`, not the web client.
//!
//! Open bug, so ignored by default:
//! `cargo test -p vellum-link --test qa_provider_ip_host -- --ignored`

use vellum_link::provider_for;

#[test]
fn a_named_host_keeps_its_site_name() {
    assert_eq!(
        provider_for("https://www.example.com/a").as_deref(),
        Some("Example")
    );
}

#[test]
#[ignore = "QA-7 open bug: an IP literal host is named after one octet"]
fn an_ip_address_is_not_named_after_one_octet() {
    for url in [
        "http://127.0.0.1:8080/page",
        "http://192.168.1.20/",
        "http://[::1]:3000/",
    ] {
        let name = provider_for(url);
        assert!(
            name.as_deref()
                .is_none_or(|name| !name.chars().all(|c| c.is_ascii_digit() || c == ':')),
            "{url} is named {name:?}"
        );
    }
}
