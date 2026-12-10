//! QA-VELM2 (see `docs/embed/qa-velm.md`, QA-7 and QA-8): a link card's site name, held to the
//! WHATWG URL standard as a browser applies it.
//!
//! Every expected host below is what Node 24's `new URL(u).host` answers (WHATWG URL, the
//! same parser as the address bar), recorded on 2026-12-09. An IP host is named after that
//! host; a URL the standard refuses, or reads as an address this crate cannot spell, gets no
//! name. The rule the cases hold: **a card is never named after one octet, or "".**
//!
//! QA-8 (fixed by QA-VELM2): `%31%32%37.0.0.1`, full-width digits, a bad port and a host with
//! a space fell through to the name rule and were called "0"; `1.2.3.4..` and `example..com`
//! were called ""; `example.com.` (a fully qualified name) was called "Com".

use vellum_link::provider_for;

#[test]
fn every_ip_spelling_a_browser_opens_is_named_as_the_address_bar_writes_it() {
    let cases = [
        ("http://127.0.0.1:8080/page", "127.0.0.1:8080"),
        ("http://127.1/", "127.0.0.1"),
        ("http://0x7f.0.0.1/", "127.0.0.1"),
        ("http://0x7F000001/", "127.0.0.1"),
        ("http://017700000001/", "127.0.0.1"),
        ("http://2130706433/", "127.0.0.1"),
        ("http://4294967295/", "255.255.255.255"),
        ("http://0x/", "0.0.0.0"),
        ("http://0.0.0.0/", "0.0.0.0"),
        ("http://127.0.0.1./", "127.0.0.1"),
        ("http://1.2.3.4.", "1.2.3.4"),
        ("HTTP://127.0.0.1/", "127.0.0.1"),
        ("http://127.0.0.1:0080/", "127.0.0.1"),
        ("http://1.2.3.4:/", "1.2.3.4"),
        ("http://1.2.3.4:443/", "1.2.3.4:443"),
        ("https://1.2.3.4:80/", "1.2.3.4:80"),
        ("http://127.0.0.1:65535/", "127.0.0.1:65535"),
        ("http://user:pass@10.0.0.1:8080/x", "10.0.0.1:8080"),
        ("http://example.com@127.0.0.1/", "127.0.0.1"),
        ("http://127.0.0.1\\x", "127.0.0.1"),
        ("http://10.0.0.1?x", "10.0.0.1"),
        ("http://10.0.0.1#y", "10.0.0.1"),
        (" http://10.1.1.1/ ", "10.1.1.1"),
        ("127.0.0.1:8080/x", "127.0.0.1:8080"),
        ("192.168.0.1", "192.168.0.1"),
        ("http://[::1]", "[::1]"),
        ("http://[::1]:80/", "[::1]"),
        ("https://[::1]:443/", "[::1]"),
        ("http://user@[::1]:99/", "[::1]:99"),
        ("http://[0:0:0:0:0:0:0:1]/", "[::1]"),
        ("http://[::]/", "[::]"),
        ("http://[1::]/", "[1::]"),
        ("http://[2001:DB8::1]/", "[2001:db8::1]"),
        ("http://[1:0:0:2:0:0:0:3]/", "[1:0:0:2::3]"),
        ("http://[1:0:0:2:0:0:3:4]/", "[1::2:0:0:3:4]"),
        ("http://[::ffff:1.2.3.4]/", "[::ffff:102:304]"),
    ];
    for (url, name) in cases {
        assert_eq!(provider_for(url).as_deref(), Some(name), "{url}");
    }
}

#[test]
fn a_host_the_standard_refuses_or_this_crate_cannot_spell_gets_no_name() {
    for url in [
        // Refused by the standard.
        "http://256.256.256.256/",
        "http://4294967296/",
        "http://example.123/",
        "http://1.2.3.09/",
        "http://08/",
        "http://0x100000000/",
        "http://1.0x1000000/",
        "http://1.2.0x10000/",
        "http://1.2.65536/",
        "http://1.2.3.4.5/",
        "http://.1.2.3/",
        "http://1..2.3/",
        "http://[::1%25en0]/",
        "http://[1:2:3:4:5:6:7:8:9]/",
        "http://127.0.0.1:65536/",
        "http://127.0.0.1 /",
        // A browser opens these as 127.0.0.1; this crate does not decode them, so no name
        // rather than "0" (QA-8).
        "http://%31%32%37.0.0.1/",
        "http://\u{ff11}\u{ff12}\u{ff17}.0.0.1/",
        // Malformed names (QA-8): no "" and no octet.
        "http://1.2.3.4../",
        "http://example..com/",
        "http://example.com../",
        // Not the web.
        "ftp://127.0.0.1/",
    ] {
        let name = provider_for(url);
        assert_eq!(name, None, "{url} is named {name:?}");
    }
}

#[test]
fn a_fully_qualified_name_is_named_after_its_site() {
    assert_eq!(provider_for("http://example.com./").as_deref(), Some("Example"));
    assert_eq!(provider_for("https://www.youtube.com./watch").as_deref(), Some("YouTube"));
    assert_eq!(provider_for("http://example.co.uk./").as_deref(), Some("Example"));
    // Unchanged names.
    assert_eq!(provider_for("http://foo.0x1g/").as_deref(), Some("Foo"));
    assert_eq!(provider_for("http://127.0.0.1@example.com/").as_deref(), Some("Example"));
    assert_eq!(provider_for("http://1.2.3.4.example.com/").as_deref(), Some("Example"));
    assert_eq!(provider_for("http://a.b.example.co.uk/").as_deref(), Some("Example"));
    assert_eq!(provider_for("http://localhost:3000/"), None);
}
