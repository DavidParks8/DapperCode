use super::{
    assert_no_production_markers, cfg_attr_implies_test, cfg_expr_implies_test,
    collect_cargo_entry_points, parse_external_mod_name, parse_external_mod_targets,
    parse_include_targets, parse_path_attr, production_rust_sources, raw_string_hashes,
    resolve_mod_target, split_top_level_args, strip_rust_comments, strip_toml_comment,
};
use std::fs;

#[test]
fn production_modules_do_not_import_native_platform_apis() {
    assert_no_production_markers(
        &[
            "std::os::unix",
            "std::os::windows",
            "windows_sys::",
            "libc::",
            "rustix::",
        ],
        "production native APIs must live in dappercode-bridge-platform",
    );
}

#[test]
fn production_modules_do_not_define_cfg_split_platform_functions() {
    assert_no_production_markers(
        &[
            "#[cfg(unix",
            "#[cfg(windows",
            "#[cfg(not(unix",
            "#[cfg(not(windows",
            "#[cfg(any(unix",
            "#[cfg(any(windows",
            "target_os",
            "target_family",
        ],
        "production platform branches must live in dappercode-bridge-platform",
    );
}

#[test]
fn windows_owner_watch_remains_cancellable_and_bounded() {
    let source = include_str!("../crates/platform/src/platform/windows/process.rs");
    assert!(!source.contains("spawn_blocking"));
    assert!(!source.contains("INFINITE"));
    assert!(source.contains("WaitForSingleObject"));
    assert!(source.contains(", 0)"));
}

#[test]
fn windows_git_timeout_terminates_descendants_before_joining_readers() {
    let windows = include_str!("../crates/platform/src/platform/windows/process.rs");
    assert!(windows.contains("kill_on_drop(true)"));
    assert!(windows.contains("taskkill.exe"));
    assert!(windows.contains(r#""/T""#));
    assert!(windows.contains(r#""/F""#));
    assert!(windows.contains(".status()"));

    let terminal = include_str!("services/terminal.rs");
    let terminate = terminal
        .find("kill_git_process_group(&child)")
        .expect("Git timeout must invoke platform tree termination");
    let join_readers = terminal
        .find("stdout_task.await")
        .expect("Git execution must join its stdout reader");
    assert!(
        terminate < join_readers,
        "the process tree must be terminated before pipe readers are joined",
    );
}

#[test]
fn toml_comment_scanning_preserves_quoted_hashes() {
    assert_eq!(
        strip_toml_comment(r#"path = "C:\\#literal" # real comment"#),
        r#"path = "C:\\#literal" "#,
    );
    assert_eq!(
        strip_toml_comment("name = 'literal#hash' # real comment"),
        "name = 'literal#hash' ",
    );
    assert_eq!(strip_toml_comment("key = # comment"), "key = ");
    assert_eq!(strip_toml_comment("key = value"), "key = value");
}

#[test]
fn rust_comment_scanning_preserves_string_and_character_literals() {
    let source = r###"
let normal = "// /* not comments */";
let raw = r##"// /* raw string */"##;
let byte_raw = br#"/* byte raw string */"#;
let double_quote = '"'; // first quote comment
let escaped_double_quote = '\"'; // escaped quote comment
/* outer comment /* nested comment */ still a comment */
"###;

    let stripped = strip_rust_comments(source);
    for literal in [
        "let normal",
        "not comments",
        "let raw",
        "raw string",
        "let byte_raw",
        "byte raw string",
    ] {
        assert!(stripped.contains(literal), "{literal:?} was removed");
    }
    assert!(stripped.contains(r#"let double_quote = '"';"#));
    assert!(stripped.contains(r#"let escaped_double_quote = '\"';"#));
    assert!(!stripped.contains("first quote comment"));
    assert!(!stripped.contains("escaped quote comment"));
    assert!(!stripped.contains("outer comment"));
    assert!(!stripped.contains("still a comment"));
}

#[test]
fn raw_string_recognition_requires_a_token_boundary_and_matching_opener() {
    assert_eq!(raw_string_hashes(b"r##\"body\"##", 0), Some((4, 2)));
    assert_eq!(raw_string_hashes(b"br#\"body\"#", 0), Some((4, 1)));
    assert_eq!(raw_string_hashes(b"cr\"body\"", 0), Some((3, 0)));
    assert_eq!(raw_string_hashes(b"ar#\"body\"#", 1), None);
    assert_eq!(raw_string_hashes(b"r#'not a string", 0), None);
    assert_eq!(raw_string_hashes(b"ordinary", 0), None);
}

#[test]
fn cfg_expressions_require_test_in_every_any_branch() {
    for expression in [
        "test",
        "all(unix, test)",
        r#"all(any(test, windows), feature = "extra", test)"#,
        "any(test, all(test, windows))",
    ] {
        assert!(cfg_expr_implies_test(expression), "{expression}");
    }
    for expression in [
        "unix",
        "any(test, unix)",
        "all(unix, any(test, windows))",
        "any()",
        "all()",
    ] {
        assert!(!cfg_expr_implies_test(expression), "{expression}");
    }

    assert!(cfg_attr_implies_test(
        "#[cfg(all(unix, test))] // test-only"
    ));
    assert!(!cfg_attr_implies_test("#[cfg(any(test, windows))]"));
    assert!(!cfg_attr_implies_test(
        r#"#[cfg_attr(test, feature = "x")]"#
    ));
    assert!(!cfg_attr_implies_test("#[cfg(test)"));
}

#[test]
fn top_level_argument_splitting_handles_nested_delimiters_and_strings() {
    assert_eq!(
        split_top_level_args(r#"first, nested(a, b), "comma, escaped \" quote", last"#),
        [
            "first",
            "nested(a, b)",
            r#""comma, escaped \" quote""#,
            "last",
        ],
    );
    assert_eq!(split_top_level_args(""), Vec::<&str>::new());
    assert_eq!(split_top_level_args("), tail"), [")", "tail"]);
}

#[test]
fn external_module_attributes_and_names_are_parsed_conservatively() {
    assert_eq!(
        parse_path_attr(r#"#[path = "alternate.rs"]"#),
        Some("alternate.rs".into()),
    );
    assert_eq!(parse_path_attr("#[path = 'alternate.rs']"), None);
    assert_eq!(parse_path_attr("#[inline]"), None);

    assert_eq!(parse_external_mod_name("mod plain;"), Some("plain"));
    assert_eq!(parse_external_mod_name("pub mod public;"), Some("public"));
    assert_eq!(
        parse_external_mod_name("pub(crate) mod scoped;"),
        Some("scoped"),
    );
    assert_eq!(parse_external_mod_name("mod invalid-name;"), None);
    assert_eq!(parse_external_mod_name("mod inline { }"), None);

    let dir = tempfile::tempdir().expect("create tempdir");
    let source_path = dir.path().join("lib.rs");
    for module in [
        "inner_attribute_is_not_a_module_attribute",
        "multiline_test",
        "production",
        "renamed",
        "scoped",
    ] {
        fs::write(dir.path().join(format!("{module}.rs")), "").expect("write module source");
    }
    let source = concat!(
        "#![cfg(test)]\n",
        "mod inner_attribute_is_not_a_module_attribute;\n",
        "#[cfg(test)]\n",
        "#[path = \"renamed.rs\"]\n",
        "pub(crate) mod test_only;\n",
        "#[cfg(\n",
        "    all(unix, feature = \"extra\", test)\n",
        ")]\n",
        "mod multiline_test;\n",
        "pub mod production;\n",
        "pub(in crate) mod scoped;\n",
    );
    let targets = parse_external_mod_targets(&source_path, source);
    assert_eq!(
        targets,
        [
            (
                dir.path()
                    .join("inner_attribute_is_not_a_module_attribute.rs"),
                false
            ),
            (dir.path().join("renamed.rs"), true),
            (dir.path().join("multiline_test.rs"), true),
            (dir.path().join("production.rs"), false),
            (dir.path().join("scoped.rs"), false),
        ],
    );
}

#[test]
fn module_resolution_uses_root_sibling_and_nested_conventions() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let src = dir.path().join("src");
    fs::create_dir_all(src.join("parent/child")).expect("create nested module directory");
    fs::write(src.join("sibling.rs"), "").expect("create sibling module");
    fs::write(src.join("custom.rs"), "").expect("create custom module");
    fs::write(src.join("by_name.rs"), "").expect("create root module");
    fs::write(src.join("parent/kid.rs"), "").expect("create direct nested module");
    fs::write(src.join("parent/child/mod.rs"), "").expect("create nested mod.rs");

    assert_eq!(
        resolve_mod_target(&src.join("lib.rs"), "by_name", None),
        src.join("by_name.rs"),
    );
    assert_eq!(
        resolve_mod_target(&src.join("lib.rs"), "alias", Some("custom.rs")),
        src.join("custom.rs"),
    );
    assert_eq!(
        resolve_mod_target(&src.join("parent.rs"), "alias", Some("sibling.rs")),
        src.join("sibling.rs"),
    );
    assert_eq!(
        resolve_mod_target(&src.join("parent.rs"), "kid", None),
        src.join("parent/kid.rs"),
    );
    assert_eq!(
        resolve_mod_target(&src.join("parent.rs"), "child", None),
        src.join("parent/child/mod.rs"),
    );
    assert_eq!(
        resolve_mod_target(&src.join("parent/mod.rs"), "kid", None),
        src.join("parent/kid.rs"),
    );
}

#[test]
fn include_scanning_accepts_delimiter_forms_and_rejects_non_macros() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let source_path = dir.path().join("lib.rs");
    let source = concat!(
        "not_include!(\"ignored.rs\");\n",
        "include ! (\"first.rs\");\n",
        "include! [ \"second.rs\" ];\n",
        "include /* comment */ ! { \"third.rs\" }\n",
        "include! { unquoted };\n",
        "include!(\"missing closing quote);\n",
        "include!;\n",
        "include!();\n",
        "include!",
    );

    assert_eq!(
        parse_include_targets(&source_path, source),
        [
            dir.path().join("first.rs"),
            dir.path().join("second.rs"),
            dir.path().join("third.rs"),
        ],
    );
}

#[test]
fn cargo_entry_points_include_root_and_nested_binary_mains() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let src = dir.path().join("src");
    fs::create_dir_all(src.join("bin/tool")).expect("create nested binary");
    fs::create_dir_all(src.join("bin/no-main")).expect("create non-entry directory");
    fs::write(src.join("lib.rs"), "").expect("create lib entry");
    fs::write(src.join("main.rs"), "fn main() {}\n").expect("create main entry");
    fs::write(src.join("bin/standalone.rs"), "fn main() {}\n").expect("create bin entry");
    fs::write(src.join("bin/tool/main.rs"), "fn main() {}\n").expect("create nested bin entry");
    fs::write(src.join("bin/no-main/helper.rs"), "").expect("create non-entry module");
    fs::write(
        dir.path().join("Cargo.toml"),
        "[package]\nname = \"fixture\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[[bin]]\nname = \"configured\"\npath = \"src/custom.rs\"\n",
    )
    .expect("create manifest");
    fs::write(src.join("custom.rs"), "fn main() {}\n").expect("create configured entry");

    let entries = collect_cargo_entry_points(&src);
    for path in [
        src.join("lib.rs"),
        src.join("main.rs"),
        src.join("bin/standalone.rs"),
        src.join("bin/tool/main.rs"),
        src.join("custom.rs"),
    ] {
        assert!(entries.contains(&path), "{path:?}");
    }
    assert!(!entries.contains(&src.join("bin/no-main/helper.rs")));
}

#[test]
fn test_only_reachability_excludes_transitive_children_but_keeps_orphans() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let src = dir.path().join("src");
    fs::create_dir_all(src.join("test_root")).expect("create test module directory");
    fs::create_dir_all(src.join("live")).expect("create production module directory");
    fs::write(
        src.join("lib.rs"),
        "#[cfg(unix)]\nmod live;\n#[cfg(windows)]\nmod live;\n#[cfg(any())]\nmod missing;\n#[cfg(test)]\nmod test_root;\n",
    )
    .expect("write lib.rs");
    fs::write(
        src.join("live.rs"),
        "#[cfg(test)]\nmod test_descendant;\ninclude!(\"shared.rs\");\n#[cfg(any())]\ninclude!(\"missing_include.rs\");\n",
    )
    .expect("write live.rs");
    fs::write(
        src.join("test_root.rs"),
        "mod test_child;\ninclude!(\"shared.rs\");\n",
    )
    .expect("write test root");
    fs::write(src.join("test_root/test_child.rs"), "").expect("write test child");
    fs::write(src.join("live/test_descendant.rs"), "").expect("write test descendant");
    fs::write(src.join("shared.rs"), "").expect("write shared include");
    fs::write(src.join("orphan.rs"), "").expect("write orphan source");

    let sources = production_rust_sources(&src);
    assert!(sources.contains(&src.join("live.rs")));
    assert!(sources.contains(&src.join("shared.rs")));
    assert!(sources.contains(&src.join("orphan.rs")));
    assert!(!sources.contains(&src.join("test_root.rs")));
    assert!(!sources.contains(&src.join("test_root/test_child.rs")));
    assert!(!sources.contains(&src.join("live/test_descendant.rs")));
}

#[test]
fn production_linked_tests_suffix_file_is_not_excluded_from_source_policy() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let src = dir.path().join("src");
    fs::create_dir(&src).expect("create src dir");
    fs::write(
        src.join("lib.rs"),
        "mod prod_tests;\n#[cfg(test)]\n#[path = \"lib_tests.rs\"]\nmod tests;\n",
    )
    .expect("write lib.rs");
    fs::write(
        src.join("prod_tests.rs"),
        "pub fn bad() { let _ = libc::getpid; }\n",
    )
    .expect("write prod_tests.rs");
    fs::write(src.join("lib_tests.rs"), "#[test] fn ok() {}\n").expect("write lib_tests.rs");

    let sources = production_rust_sources(&src);
    assert!(sources.contains(&src.join("lib.rs")));
    assert!(
        sources.contains(&src.join("prod_tests.rs")),
        "production-linked *_tests.rs must remain in production policy scan",
    );
    assert!(
        !sources.contains(&src.join("lib_tests.rs")),
        "cfg(test)-only sibling *_tests.rs should be excluded",
    );
}

#[test]
fn nested_cfg_any_and_transitive_shared_includes_remain_in_production_scan() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let src = dir.path().join("src");
    fs::create_dir(&src).expect("create src dir");
    fs::write(
        src.join("lib.rs"),
        concat!(
            "#[cfg(all(any(unix, test, windows)))]\n",
            "mod nested_prod;\n",
            "#[cfg(test)]\n",
            "mod shared;\n",
            "include!(\"shared.rs\");\n",
        ),
    )
    .expect("write lib.rs");
    fs::write(src.join("nested_prod.rs"), "pub fn prod() {}\n").expect("write nested_prod.rs");
    fs::write(src.join("shared.rs"), "include!(\"leaf.rs\");\n").expect("write shared.rs");
    fs::write(src.join("leaf.rs"), "pub fn leaf() {}\n").expect("write leaf.rs");

    let sources = production_rust_sources(&src);
    assert!(
        sources.contains(&src.join("nested_prod.rs")),
        "cfg(all(any(unix, test, windows))) does not imply test and must stay in production scan",
    );
    assert!(
        sources.contains(&src.join("shared.rs")),
        "file included in production must stay in production scan even with a cfg(test) mod edge",
    );
    assert!(
        sources.contains(&src.join("leaf.rs")),
        "transitive include from a shared production file must stay in production scan",
    );
}

#[test]
fn cfg_comments_cargo_bin_entries_and_brace_includes_remain_in_production_scan() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let src = dir.path().join("src");
    let bin = src.join("bin");
    fs::create_dir_all(&bin).expect("create src/bin dir");
    fs::write(
        dir.path().join("Cargo.toml"),
        concat!(
            "[package]\n",
            r#"name = "fixture""#,
            "\n",
            r#"version = "0.1.0""#,
            "\n",
            "[[bin]]\n",
            r#"name = "custom""#,
            "\n",
            r#"path = "src/custom.rs" # comment"#,
            "\n",
        ),
    )
    .expect("write Cargo.toml");
    fs::write(
        src.join("lib.rs"),
        concat!(
            "mod live; // production\n",
            "#[cfg(test)]\n",
            r#"#[path = "live.rs"]"#,
            "\n",
            "mod live_alias;\n",
            "#[cfg(all(unix /* supported: linux, test, macOS */))]\n",
            "mod commented_prod;\n",
            "#[cfg(test)]\n",
            r#"#[path = "bin/tool.rs"]"#,
            "\n",
            "mod tool_under_test;\n",
            "#[cfg(test)]\n",
            r#"#[path = "custom.rs"]"#,
            "\n",
            "mod custom_under_test;\n",
            "#[cfg(test)]\n",
            r#"#[path = "brace_included.rs"]"#,
            "\n",
            "mod brace_included_test;\n",
            r##"const RAW: &str = r#"quote " then /* not a comment "#;"##,
            "\n",
            "const CHARS: [char; 2] = ['\\'','\"'];\n",
            r#"include /* note */ ! { "brace_included.rs" }"#,
            "\n",
        ),
    )
    .expect("write lib.rs");
    fs::write(src.join("live.rs"), "pub fn live() {}\n").expect("write live.rs");
    fs::write(src.join("commented_prod.rs"), "pub fn prod() {}\n")
        .expect("write commented_prod.rs");
    fs::write(bin.join("tool.rs"), "fn main() {}\n").expect("write bin/tool.rs");
    fs::write(src.join("custom.rs"), "fn main() {}\n").expect("write custom.rs");
    fs::write(src.join("brace_included.rs"), "pub fn inc() {}\n").expect("write brace_included.rs");

    let lib_source = fs::read_to_string(src.join("lib.rs")).expect("read lib.rs");
    assert!(
        parse_include_targets(&src.join("lib.rs"), &lib_source)
            .contains(&src.join("brace_included.rs")),
        "include! after raw string and escaped quote char literal must be detected",
    );

    let sources = production_rust_sources(&src);
    assert!(
        sources.contains(&src.join("live.rs")),
        "trailing line comment on production mod must not drop it when a cfg(test) alias exists",
    );
    assert!(
        sources.contains(&src.join("commented_prod.rs")),
        "comment containing `, test,` inside cfg(all(...)) must not hide production module",
    );
    assert!(
        sources.contains(&bin.join("tool.rs")),
        "Cargo src/bin/*.rs entry point must remain in production scan even if referenced by cfg(test)",
    );
    assert!(
        sources.contains(&src.join("custom.rs")),
        "explicit [[bin]] path with trailing TOML comment must remain in production scan",
    );
    assert!(
        sources.contains(&src.join("brace_included.rs")),
        "commented brace-form include! target must remain in production scan even with a cfg(test) alias",
    );
}
