import { afterEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MarkdownView } from "./markdown-view";

const actions = vi.hoisted(() => ({
  download: vi.fn(),
  openMediaPreview: vi.fn(),
  requestMediaPreviewUrl: vi.fn(),
}));
vi.mock("./file-download-link", () => ({ useFileDownload: () => actions }));
vi.mock("./media-preview", () => ({ useMediaPreview: () => actions }));

const originalMatchMedia = window.matchMedia;

afterEach(() => {
  cleanup();
  actions.requestMediaPreviewUrl.mockReset();
  vi.unstubAllGlobals();
  window.matchMedia = originalMatchMedia;
});

function mockCoarsePointer(matches: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

describe("MarkdownView soft breaks", () => {
  it("preserves single returns only when requested and never doubles Markdown hard breaks", () => {
    const text = "第一行\r\n第二行\n第三行  \n第四行";
    const { container, rerender } = render(<MarkdownView text={text} />);
    expect(container.querySelectorAll("p br")).toHaveLength(1);

    rerender(<MarkdownView text={text} tone="on-primary" preserveSoftBreaks />);
    expect(container.querySelectorAll("p br")).toHaveLength(3);
    expect(container.querySelector("p")?.textContent).toBe("第一行\n第二行\n第三行\n第四行");
    expect(container.querySelector("p")).not.toHaveClass("whitespace-pre-wrap");
  });

  it.each([
    ["tight", "- 第一项\n- 第二项", 0],
    ["loose", "- 第一项\n\n- 第二项", 2],
  ])("keeps layout whitespace in a %s list collapsible", (_, text, paragraphs) => {
    const { container } = render(<MarkdownView text={text} tone="on-primary" preserveSoftBreaks />);
    expect(container.querySelectorAll("ul > li")).toHaveLength(2);
    expect(container.querySelectorAll("li > p")).toHaveLength(paragraphs);
    expect(container.querySelector("br, .whitespace-pre-wrap")).toBeNull();
  });

  it("keeps nested bullet lists compact around bold text and inline code", () => {
    const text = "- Flova Lab：\n  - 当前 **HEAD**\n  - 本轮增量 `abc`";
    const { container } = render(<MarkdownView text={text} tone="on-primary" preserveSoftBreaks />);
    expect(container.querySelectorAll("ul > li > ul > li")).toHaveLength(2);
    expect(container.querySelector("li strong")).toHaveTextContent("HEAD");
    expect(container.querySelector("li code")).toHaveTextContent("abc");
    expect(container.querySelector("br, .whitespace-pre-wrap")).toBeNull();
  });

  it("breaks only prose inside nested lists and keeps the cursor in the final item", () => {
    const text = "- Flova Lab：\n  1. 当前 **HEAD**\n     下一行\n  2. 本轮 `code`";
    const { container } = render(
      <MarkdownView
        text={text}
        tone="on-primary"
        preserveSoftBreaks
        trailingInline={<span data-testid="cursor" />}
      />,
    );
    const list = container.querySelector("ul > li > ol")!;
    expect(list).toBeInTheDocument();
    expect(list.querySelector("li:first-child > strong + br")).toBeInTheDocument();
    expect(list.querySelector("li:last-child > code")?.nextSibling).toBe(
      within(container).getByTestId("cursor"),
    );
    expect(container.querySelectorAll("br")).toHaveLength(1);
    expect(container.querySelector(".whitespace-pre-wrap")).toBeNull();
  });

  it("preserves soft breaks within formatted text without splitting math or code", () => {
    const text = [
      "抽象的**“心像”\n第二行**是核心",
      "",
      "$$",
      "x +",
      "y",
      "$$",
      "",
      "```text",
      "one",
      "  two",
      "```",
    ].join("\n");
    const { container } = render(<MarkdownView text={text} tone="on-primary" preserveSoftBreaks />);
    expect(container.querySelector("strong > br")).toBeInTheDocument();
    expect(container.querySelectorAll("br")).toHaveLength(1);
    const formula = container.querySelector(".katex-display annotation");
    expect(formula?.textContent?.trim()).toBe("x +\ny");
    expect(container.querySelector("pre code")?.textContent).toBe("one\n  two\n");
  });
});

describe("MarkdownView math", () => {
  function expressions(container: HTMLElement) {
    return Array.from(container.querySelectorAll(".katex annotation"), (node) =>
      node.textContent?.trim(),
    );
  }

  it("renders inline math alongside Chinese, English and other Markdown", () => {
    const text =
      "在第 $n-2$ 层和第$n-2$层，layer$n-2$th，cost $O(N \\log N)$，$\\alpha + \\beta$ 与 $x_i^2$。";
    const { container } = render(<MarkdownView text={text} />);
    expect(expressions(container)).toEqual([
      "n-2",
      "n-2",
      "n-2",
      "O(N \\log N)",
      "\\alpha + \\beta",
      "x_i^2",
    ]);
    expect(container.querySelector(".katex-display, .katex-error, code")).toBeNull();
  });

  it.each([
    "$$E = mc^2$$",
    "$$\nE = mc^2\n$$",
    "\\[E = mc^2\\]",
    "\\[\nE = mc^2\n\\]",
    "\\[\r\nE = mc^2\r\n\\]",
  ])("renders display math for %s and keeps the surrounding paragraphs", (formula) => {
    const { container } = render(<MarkdownView text={"公式\n\n" + formula + "\n\n结论"} />);
    expect(container.querySelector(".katex-display .katex-html")).toBeInTheDocument();
    expect(container.querySelector("pre, code, .hljs, .katex-error")).toBeNull();
    expect(expressions(container)).toEqual(["E = mc^2"]);
    expect(container.textContent).toMatch(/^公式[\s\S]*结论$/);
  });

  it("preserves line breaks and paired backslashes in a multi-line display", () => {
    const tex = "\\begin{aligned}\nx &= 1 \\\\\ny &= \\frac{1}{2}\n\\end{aligned}";
    const { container } = render(<MarkdownView text={"\\[\n" + tex + "\n\\]"} />);
    expect(expressions(container)).toEqual([tex]);
    expect(container.querySelector(".katex-display .katex-html")).toBeInTheDocument();
  });

  it("protects TeX markup from emphasis and file linkification, without disabling either in prose", () => {
    const text = "抽象的**“心像”**与\\(x_i * y_j + \\text{/tmp/test.ts}\\)，打开 /tmp/data.ts";
    const { container } = render(<MarkdownView text={text} />);
    expect(expressions(container)).toEqual(["x_i * y_j + \\text{/tmp/test.ts}"]);
    expect(container.querySelector("strong")).toHaveTextContent("“心像”");
    expect(container.querySelector(".katex-display, em")).toBeNull();
    expect(container.querySelectorAll('[data-slot="inline-file-download-link"]')).toHaveLength(1);
    expect(container.querySelector('[data-slot="inline-file-download-link"]')).toHaveTextContent(
      "/tmp/data.ts",
    );
  });

  it.each([
    "$10 涨到 $20",
    "售价 $50，折后 $30",
    "echo $HOME 和 $PATH",
    "echo $HOME/$PATH",
    "echo $HOME-$PATH",
    "echo $HOME+$PATH",
    "$10-$20",
    "foo$bar$",
    "a $ b $ c",
    "a $b $ c",
    "a $ b$ c",
    "\\$100",
    "\\$x\\$",
  ])("keeps literal dollar signs in %s", (text) => {
    const { container } = render(<MarkdownView text={text} />);
    expect(container.querySelector(".katex, .katex-error")).toBeNull();
    expect(container.textContent).toBe(text.replaceAll("\\$", "$"));
  });

  it("isolates prices, shell variables and real formulas in the same paragraph", () => {
    const { container } = render(
      <MarkdownView text="售价 $50，折后 $30，复杂度 $O(n)$。echo $HOME 和 $PATH，结果 $x_i$" />,
    );
    expect(expressions(container)).toEqual(["O(n)", "x_i"]);
    expect(container.textContent).toContain("售价 $50，折后 $30");
    expect(container.textContent).toContain("echo $HOME 和 $PATH");
  });

  it.each(["", "js", "math"])("leaves inline code and fenced %s examples untouched", (language) => {
    const example = "$n-2$ 与 $$a^2$$、\\(x_i\\) 和 \\[y\\]";
    const text = ["`" + example + "`", "", "```" + language, example, "```"].join("\n");
    const { container } = render(<MarkdownView text={text} />);
    expect(container.querySelector(".katex, .katex-error")).toBeNull();
    expect(container.querySelector("p code")?.textContent).toBe(example);
    expect(container.querySelector("pre code")?.textContent?.trim()).toBe(example);
  });

  it("keeps one trailing control outside math as streamed input changes", () => {
    const stop = <button type="button">停止</button>;
    const view = (text: string) => (
      <MarkdownView text={text} trailingInline={stop} tone="on-primary" preserveSoftBreaks />
    );
    const { container, rerender } = render(view(""));
    for (const text of [
      "计算 $\\frac{1",
      "计算 \\(x_i",
      "\\[\n\\frac{a}{",
      "$$",
      "$$E = mc",
      "计算 $\\frac{1}{2}$",
      "- 结果 $x$",
      "结果 \\(x_i\\)",
      "结果 \\[x_i\\]",
      "$$E = mc^2$$",
      "$$\n\\frac{1}{2}",
      "$$\n\\frac{1}{2}\n$$",
      "$\\frac{1}{$",
      "```tex\n$n-2$",
    ]) {
      rerender(view(text));
      const control = within(container).getByRole("button", { name: "停止" });
      expect(control.closest(".katex, .katex-display, .katex-error, code, pre")).toBeNull();
      expect(container.querySelector('[data-tone="on-primary"]')).toContainElement(control);
      expect(container.textContent).not.toContain("\uE000");
      if (text === "$$\n\\frac{1}{2}") expect(container.textContent).toContain(text);
      if (text === "$$\n\\frac{1}{2}\n$$") expect(expressions(container)).toEqual(["\\frac{1}{2}"]);
    }
  });

  it("degrades invalid math locally and still renders the next expression", () => {
    const { container } = render(<MarkdownView text={"$\\frac{1}{$ 和 $x^2$"} />);
    expect(container.querySelector(".katex-error")).toHaveTextContent("\\frac{1}{");
    expect(expressions(container)).toEqual(["x^2"]);
  });

  it("does not grant trusted HTML, links or external resource access to math macros", () => {
    const text =
      "$\\href{javascript:alert(1)}{x}$ $\\htmlId{unsafe}{x}$ $\\includegraphics{https://example.com/x.png}$";
    const { container } = render(<MarkdownView text={text} />);
    expect(
      container.querySelector("a, img, script, #unsafe, [href], [src], [onclick], [role=button]"),
    ).toBeNull();
    expect(container.querySelectorAll(".katex, .katex-error")).toHaveLength(3);
  });

  it("limits recursive expansion and oversized user dimensions", () => {
    const { container } = render(
      <MarkdownView text={"$\\def\\a{\\a}\\a$ $\\rule{900em}{900em}$"} />,
    );
    expect(container.querySelector(".katex-error")).toBeInTheDocument();
    expect(container.querySelector(".katex .rule")?.getAttribute("style")).toContain("50em");
    expect(container.innerHTML).not.toContain("900em;");
  });
});

describe("MarkdownView CJK emphasis", () => {
  it("opens strong emphasis directly between a Han character and a quotation mark", () => {
    const { container } = render(
      <MarkdownView text="E (Embedding)：不看原始像素，全压缩成抽象的**“心像”**；" />,
    );
    expect(container.querySelector("strong")?.textContent).toBe("“心像”");
    expect(container.textContent).toBe("E (Embedding)：不看原始像素，全压缩成抽象的“心像”；");
  });

  it("resolves both ends of adjacent quoted and symbol-heavy terms", () => {
    const { container } = render(
      <MarkdownView text="抽象的**“心像”**是核心，提升**50%**以上，支持**C++**开发" />,
    );
    expect(Array.from(container.querySelectorAll("strong"), (el) => el.textContent)).toEqual([
      "“心像”",
      "50%",
      "C++",
    ]);
  });

  it("preserves the image preview action inside a strong link", () => {
    const { container } = render(
      <MarkdownView text="参见**[架构图](file:///Users/cat/chart.png)**说明" />,
    );
    const link = container.querySelector('strong [data-slot="inline-image-preview-link"]');
    expect(link).toHaveTextContent("架构图");
    fireEvent.click(link!);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("/Users/cat/chart.png");
  });

  it("preserves underscores before CJK emphasis in the same paragraph", () => {
    const { container } = render(
      <MarkdownView text="user_id 与 _name_ 对应抽象的**“心像”**说明" />,
    );
    expect(container.querySelector("em")?.textContent).toBe("name");
    expect(container.querySelector("strong")?.textContent).toBe("“心像”");
    expect(container.textContent).toBe("user_id 与 name 对应抽象的“心像”说明");
  });

  it("keeps single tilde ranges but parses double-tilde deletion", () => {
    const { container } = render(<MarkdownView text="3~5 分钟或 15~20 分钟，~~删除~~" />);
    expect(container.textContent).toBe("3~5 分钟或 15~20 分钟，删除");
    expect(Array.from(container.querySelectorAll("del"), (el) => el.textContent)).toEqual(["删除"]);
  });

  it("handles GFM table cells, strikethrough and emphasis inside a link label", () => {
    const text = [
      "| 表示 | 状态 |",
      "| --- | --- |",
      "| 压缩为**“心像”**而非像素 | 废弃的~~“旧方案”~~说明 |",
      "",
      "[改为*“新方案”*说明](https://example.com)",
    ].join("\n");
    const { container } = render(<MarkdownView text={text} />);
    expect(container.querySelector("td strong")?.textContent).toBe("“心像”");
    expect(container.querySelector("td del")?.textContent).toBe("“旧方案”");
    expect(container.querySelector("a em")?.textContent).toBe("“新方案”");
  });

  it.each(["あ", "カ", "한", "ㄅ", "𠀀", "🌱"])("uses full code points next to %s", (char) => {
    const { container } = render(<MarkdownView text={char + "**“术语”**" + char} />);
    expect(container.querySelector("strong")?.textContent).toBe("“术语”");
  });

  it.each([
    "`抽象的**“心像”**`",
    "```text\n抽象的**“心像”**\n```",
    "2 * 3 = 6",
    'a*"b"*c',
    'user_"id"_name',
    "变量_“名称”_值",
    "apps/**/test.ts",
    "中文** 空格 **中文",
  ])("leaves protected and non-flanking input intact: %s", (text) => {
    const { container } = render(<MarkdownView text={text} />);
    expect(container.querySelector("strong, em, del")).toBeNull();
    expect(container.textContent?.trim()).toBe(text.startsWith("`") ? "抽象的**“心像”**" : text);
  });
});

describe("MarkdownView inline local paths", () => {
  it("keeps long filenames, annotations and adjacent links inline in numbered lists", () => {
    const image = "Transformer-单层内部解剖图.png";
    const guide = "MiniMax-M4-导读.html";
    const report = "MiniMax_M4_Technical_Report.pdf";
    const link = (name: string) => `[${name}](file:///Users/cat/${name})`;
    const text = [
      `3. ${link(image)}（残差、归一化）`,
      "4. 补充说明",
      `5. 原书与完整中文导读：${link(guide)} | ${link(report)}`,
    ].join("\n");
    const { container } = render(<MarkdownView text={text} />);
    const items = within(container).getAllByRole("listitem");
    expect(items[0].textContent).toBe(`${image}（残差、归一化）`);
    expect(items[2].textContent).toBe(`原书与完整中文导读：${guide} | ${report}`);

    for (const name of [image, guide, report]) {
      const path = `/Users/cat/${name}`;
      const label = name === image ? "预览" : "下载";
      const button = within(container).getByRole("button", { name: `${label} ${path}` });
      expect(button.tagName).toBe("SPAN");
      expect(button).toHaveAttribute("tabindex", "0");
      expect(button).toHaveAttribute("title", path);
      expect(button).toHaveClass(
        "inline",
        "text-left",
        "align-baseline",
        "[overflow-wrap:anywhere]",
      );
      expect(button.textContent).toBe(name);
      const prefix = button.querySelector(":scope > .whitespace-nowrap");
      expect(prefix?.querySelector("svg")).toBeInTheDocument();
      expect(prefix?.textContent).toBe(name[0]);
      expect(prefix?.nextSibling?.textContent).toBe(name.slice(1));

      const action = name === image ? actions.openMediaPreview : actions.download;
      action.mockClear();
      fireEvent.click(button);
      expect(action).toHaveBeenCalledExactlyOnceWith(path);
      for (const key of ["Enter", " "]) {
        action.mockClear();
        expect(fireEvent.keyDown(button, { key })).toBe(false);
        expect(action).toHaveBeenCalledExactlyOnceWith(path);
      }
      expect(fireEvent.keyDown(button, { key: "Tab" })).toBe(true);
      expect(action).toHaveBeenCalledOnce();
    }
  });

  it("keeps the first grapheme intact and preserves the rest of a formatted label", () => {
    const { container } = render(
      <MarkdownView text="[👍🏽项目**报告**.pdf](file:///Users/cat/report.pdf)" />,
    );
    const button = within(container).getByRole("button");
    expect(button.querySelector(".whitespace-nowrap")?.textContent).toBe("👍🏽");
    expect(button.querySelector("strong")?.textContent).toBe("报告");
    expect(button.textContent).toBe("👍🏽项目报告.pdf");
  });

  it("leaves a leading formatted child untouched", () => {
    const { container } = render(
      <MarkdownView text="[**手册**.pdf](file:///Users/cat/manual.pdf)" />,
    );
    const button = within(container).getByRole("button");
    expect(button.querySelector(".whitespace-nowrap")).toBeNull();
    expect(button.querySelector("svg + strong")?.textContent).toBe("手册");
    expect(button.textContent).toBe("手册.pdf");
  });
});

describe("MarkdownView XSS 防护", () => {
  it.each([
    "file:///path/a.ts#L10-L20",
    "/path/a.ts#L10-L20",
    "file:///path/a.ts:10:4",
    "file:///path/a.ts#123",
    "file:///path/a.ts#L123C4",
  ])("downloads the source file behind %s", (href) => {
    const { container } = render(<MarkdownView text={"[打开](" + href + ")"} />);
    fireEvent.click(container.querySelector('[data-slot="inline-file-download-link"]')!);
    expect(actions.download).toHaveBeenLastCalledWith("/path/a.ts");
  });

  it.each([
    "javascript:alert(1)",
    "file://remote/a.png",
    "file:////remote/a.png",
    "file:///a.png?x=1",
    "file:///a.png#top",
    "file:///a%00.png",
    "file:///a%7F.png",
    "file:///%2Fhost/a.png",
    "",
  ])("leaves rejected links inert for %s", (href) => {
    const { container } = render(<MarkdownView text={"[无效](" + href + ")"} />);
    expect(container.querySelector('a, button, [role="button"]')).toBeNull();
    expect(container.querySelector("span")).toHaveTextContent("无效");
  });

  it("treats each delegated attachment line as one literal local path, including spaces and Markdown characters", () => {
    const paths = [
      "/tmp/样本 @1 [mix](2).ogg",
      "C:\\Work files\\未命名_test",
      "/tmp/dev-anywhere/delegate-a/补丁.patch",
    ];
    const text =
      "来自会话 sender · 原消息 12345678 · 协作模式\n" +
      paths.map((path) => "- " + path).join("\n") +
      "\n\n**正文**";
    const { container } = render(<MarkdownView text={text} tone="on-primary" preserveSoftBreaks />);
    const buttons = within(container).getAllByRole("button");
    expect(buttons.map((node) => node.getAttribute("title"))).toEqual(paths);
    expect(buttons.map((node) => node.textContent)).toEqual(paths);
    fireEvent.click(buttons[0]);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith(paths[0]);
    fireEvent.click(buttons[1]);
    expect(actions.download).toHaveBeenLastCalledWith(paths[1]);
    expect(container.querySelector("strong")).toHaveTextContent("正文");
  });

  it("previews inline audio and file URI links with a music icon by pointer or keyboard", () => {
    const { container } = render(
      <MarkdownView text="听 ./讲解.ogg 和 [样本](file:///tmp/试听%201.m4a)" />,
    );
    const buttons = within(container).getAllByRole("button");
    expect(buttons).toHaveLength(2);
    for (const link of buttons) {
      expect(link).toHaveAttribute("data-slot", "inline-audio-preview-link");
      expect(link.querySelector(".lucide-music")).not.toBeNull();
    }
    fireEvent.click(buttons[0]);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("./讲解.ogg");
    fireEvent.keyDown(buttons[1], { key: "Enter" });
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("/tmp/试听 1.m4a");
  });

  it("links file URIs and explicit standalone paths inside inline code without taking over ordinary inline code", () => {
    const text = [
      "`file:///tmp/a%20b.png#L10` `/tmp/da-p019/assets/art-concept-v1.png` `~/clips/demo.wav` `package.json` `data/x.py:172` `const p = '/tmp/a.png'`",
      "",
      "| result |",
      "| --- |",
      "| `file:///C:/Users/cat/report.md:10:4` |",
    ].join("\n");
    const { container } = render(<MarkdownView text={text} tone="on-primary" />);
    const links = within(container).getAllByRole("button");
    expect(links).toHaveLength(4);
    fireEvent.click(links[0]);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("/tmp/a b.png");
    fireEvent.click(links[1]);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith(
      "/tmp/da-p019/assets/art-concept-v1.png",
    );
    fireEvent.click(links[2]);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("~/clips/demo.wav");
    fireEvent.click(links[3]);
    expect(actions.download).toHaveBeenLastCalledWith("C:/Users/cat/report.md");
    const codes = container.querySelectorAll(
      '[data-slot="markdown-inline-code"][data-wrap="break-all"][data-tone="on-primary"]',
    );
    expect(Array.from(codes, (c) => c.textContent)).toEqual([
      "package.json",
      "data/x.py:172",
      "const p = '/tmp/a.png'",
    ]);
  });

  it("links standalone backtick paths with spaces, @, and #L fragments while rejecting multi-arg code", () => {
    const text =
      "`/tmp/My Art.png` `/tmp/方案@2.png` `/tmp/a.ts#L10` `/tmp/a.png /tmp/b.png` `https://example.com/a.png`";
    const { container } = render(<MarkdownView text={text} />);
    const links = within(container).getAllByRole("button");
    expect(links.map((node) => node.textContent)).toEqual([
      "/tmp/My Art.png",
      "/tmp/方案@2.png",
      "/tmp/a.ts#L10",
    ]);
    fireEvent.click(links[0]);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("/tmp/My Art.png");
    fireEvent.click(links[1]);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("/tmp/方案@2.png");
    fireEvent.click(links[2]);
    expect(actions.download).toHaveBeenLastCalledWith("/tmp/a.ts");
    const codes = container.querySelectorAll('[data-slot="markdown-inline-code"]');
    expect(Array.from(codes, (c) => c.textContent)).toEqual([
      "/tmp/a.png /tmp/b.png",
      "https://example.com/a.png",
    ]);
  });

  it("keeps non-assistant local Markdown images click-only and HTTPS images native", () => {
    const paths = ["file:///tmp/猫%20A.png", "/Users/cat/image.png", "C:/Users/cat/image.png"];
    const text =
      paths.map((p) => `![打开](${p})`).join(" ") +
      " ![拒绝](file://remote/secret.png) ![web](https://example.org/demo.png)";
    actions.openMediaPreview.mockClear();
    const { container } = render(<MarkdownView text={text} />);
    expect(actions.openMediaPreview).not.toHaveBeenCalled();
    expect(actions.requestMediaPreviewUrl).not.toHaveBeenCalled();
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector("img")?.src).toBe("https://example.org/demo.png");
    const links = within(container).getAllByRole("button");
    expect(links).toHaveLength(3);
    links.forEach((link) => fireEvent.click(link));
    expect(actions.openMediaPreview.mock.calls).toEqual([
      ["/tmp/猫 A.png"],
      [paths[1]],
      [paths[2]],
    ]);
  });

  it("keeps bare URI labels and routes decoded paths to the matching action", () => {
    const text =
      "查看 file:///Users/test/图片%20A.png，下载 file://localhost/path/a.ts#L10-L20 或 FILE:///C:/clips/demo%20video.mp4";
    const { container } = render(<MarkdownView text={text} />);
    expect(container.textContent).toBe(text);
    const buttons = within(container).getAllByRole("button");
    expect(buttons).toHaveLength(3);
    fireEvent.click(buttons[0]);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("/Users/test/图片 A.png");
    fireEvent.click(buttons[1]);
    expect(actions.download).toHaveBeenLastCalledWith("/path/a.ts");
    fireEvent.click(buttons[2]);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("C:/clips/demo video.mp4");
  });
  it("uses theme-aware prose tokens instead of permanently inverted prose", () => {
    const { container } = render(<MarkdownView text={"hello"} />);
    const root = container.querySelector('[data-slot="markdown-view"]');
    expect(root?.getAttribute("data-tone")).toBe("default");
  });

  it("drops script tags", () => {
    // 使用段落分隔保证 hello 是独立文本节点, 而非内联在 raw HTML 块里被 skipHtml 一并丢弃
    const { container } = render(<MarkdownView text={"<script>alert(1)</script>\n\nhello"} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("hello");
  });

  it("drops iframe tags", () => {
    const { container } = render(<MarkdownView text={'<iframe src="evil"></iframe>text'} />);
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("drops object and embed", () => {
    const { container } = render(<MarkdownView text={"<object></object><embed></embed>text"} />);
    expect(container.querySelector("object")).toBeNull();
    expect(container.querySelector("embed")).toBeNull();
  });

  it("renders fenced code block", () => {
    const { container } = render(<MarkdownView text={"```ts\nconst x = 1;\n```"} />);
    expect(container.querySelector("pre")).not.toBeNull();
  });

  it("wraps unlabelled fenced code block in an overflow container", () => {
    const { container } = render(
      <MarkdownView text={"```\ndata/pipeline/sticker/sticker_cluster.py:172\n```"} />,
    );
    const code = container.querySelector("pre code");
    expect(code?.textContent).toContain("sticker_cluster.py");
    expect(code?.closest('[data-slot="markdown-code-block"]')?.getAttribute("data-overflow")).toBe(
      "horizontal",
    );
  });

  it("allows long inline code to break inside chat bubbles", () => {
    const { container } = render(
      <MarkdownView text={"`data/pipeline/sticker/sticker_cluster.py:172`"} />,
    );
    const code = container.querySelector("code");
    expect(code?.getAttribute("data-slot")).toBe("markdown-inline-code");
    expect(code?.getAttribute("data-wrap")).toBe("break-all");
  });

  it("keeps inline code readable on primary user bubbles", () => {
    const { container } = render(<MarkdownView text={"`package.json`"} tone="on-primary" />);
    const code = container.querySelector("code");
    expect(code?.getAttribute("data-tone")).toBe("on-primary");
  });

  it("renders external links with target=_blank + rel noopener", () => {
    const { container } = render(<MarkdownView text={"[click](https://example.com)"} />);
    const link = container.querySelector("a");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
  });

  it("allows long external links to wrap inside mobile chat bubbles", () => {
    const longUrl =
      "https://www.nhlbi.nih.gov/health/insomnia/sleep-health-and-mental-health-reference";
    const { container } = render(<MarkdownView text={longUrl} />);
    const link = container.querySelector<HTMLElement>('[data-slot="inline-web-link"]');
    expect(link?.getAttribute("data-wrap")).toBe("anywhere");
  });

  it("opens external links on desktop only with cmd/ctrl click", () => {
    mockCoarsePointer(false);
    const { container } = render(<MarkdownView text={"[click](https://example.com)"} />);
    const link = container.querySelector("a");
    expect(link).not.toBeNull();

    const plainClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    expect(link?.dispatchEvent(plainClick)).toBe(false);
    expect(plainClick.defaultPrevented).toBe(true);

    const modifiedClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
    });
    expect(link?.dispatchEvent(modifiedClick)).toBe(true);
    expect(modifiedClick.defaultPrevented).toBe(false);
  });

  it("opens external links on mobile tap without modifiers", () => {
    mockCoarsePointer(true);
    const { container } = render(<MarkdownView text={"[click](https://example.com)"} />);
    const link = container.querySelector("a");
    const plainTap = new MouseEvent("click", { bubbles: true, cancelable: true });
    expect(link?.dispatchEvent(plainTap)).toBe(true);
    expect(plainTap.defaultPrevented).toBe(false);
  });

  // GFM 表格在超出 bubble 宽度时需横向滚动, 关键是 <table> 外必须有 overflow-x 容器
  // 否则长表格 (如语言对比表) 会被 max-w-[80%] bubble 挤压换行
  it("wraps GFM table in overflow-x container", () => {
    const md = "| A | B |\n| - | - |\n| 1 | 2 |";
    const { container } = render(<MarkdownView text={md} />);
    const table = container.querySelector("table");
    expect(table).not.toBeNull();
    expect(table?.parentElement?.getAttribute("data-overflow")).toBe("horizontal");
  });
});

describe("assistant Markdown images", () => {
  it("waits for a final message near the viewport and opens the viewer only on click", async () => {
    let intersect!: IntersectionObserverCallback;
    const observe = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          intersect = callback;
        }
        observe = observe;
        disconnect = vi.fn();
      },
    );
    const text = "![猫](file:///tmp/猫%20A.png) ![外网](https://example.com/photo.png)";
    const view = (isPartial: boolean) => (
      <MarkdownView text={text} assistantMessageId="a" isPartial={isPartial} />
    );
    actions.openMediaPreview.mockClear();
    actions.requestMediaPreviewUrl.mockResolvedValue({
      path: "/tmp/猫 A.png",
      url: "/snapshot?variant=art",
    });
    const { container, rerender } = render(view(true));
    expect(observe).not.toHaveBeenCalled();
    rerender(view(false));
    expect(observe).toHaveBeenCalledOnce();
    expect(actions.requestMediaPreviewUrl).not.toHaveBeenCalled();
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector("img")?.src).toBe("https://example.com/photo.png");
    await act(async () =>
      intersect(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      ),
    );
    const image = container.querySelector('img[alt="猫"]')!;
    expect(image).toHaveAttribute("src", "/snapshot?variant=art");
    fireEvent.load(image);
    expect(image).toHaveClass("object-contain", "max-h-96");
    expect(actions.openMediaPreview).not.toHaveBeenCalled();
    fireEvent.click(image);
    expect(actions.openMediaPreview).toHaveBeenCalledWith("/tmp/猫 A.png");
    expect(actions.requestMediaPreviewUrl).toHaveBeenCalledOnce();
  });

  it("deduplicates prose, URI links, lists and inline code and excludes full images and fences", async () => {
    const text = [
      "文件 /tmp/a.png 和 file:///tmp/a.png，参见 [样例](file:///tmp/b%20c.png)",
      "- `/tmp/a.png`、`old.png`、`dir/x.webp`",
      "- [原图](/tmp/full.png) ![图](/tmp/full.png)",
      "- [外部](https://example.org/foo.jpg) ![拒绝](file://remote/bad.png)",
      "",
      "~~~md",
      "/tmp/ignored.jpg ![no](/tmp/example.png)",
      "~~~",
    ].join("\n");
    actions.requestMediaPreviewUrl.mockImplementation(async (path: string) => {
      if (path === "old.png") throw new Error("missing");
      return { path, url: "/url/" + path };
    });
    const { container } = render(<MarkdownView assistantMessageId="a" text={text} />);
    await waitFor(() => expect(container.querySelectorAll("img")).toHaveLength(4));
    const paths = actions.requestMediaPreviewUrl.mock.calls.map(([p]) => p);
    expect(paths.sort()).toEqual(
      ["/tmp/a.png", "/tmp/b c.png", "old.png", "dir/x.webp", "/tmp/full.png"].sort(),
    );
    const strip = container.querySelector('[data-slot="assistant-image-strip"]')!;
    expect(strip.querySelectorAll("img")).toHaveLength(3);
    for (const image of strip.querySelectorAll("img")) fireEvent.load(image);
    expect(within(container).getByRole("button", { name: "预览 /tmp/b c.png" })).toBeTruthy();
    fireEvent.click(strip.querySelector("img")!);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("/tmp/a.png");
  });

  it("hides failed probes, falls back to text and caps automatic image loads at twelve including in-place images", async () => {
    const text = [
      "![原图](a.png) ![不存在](missing.png)",
      ...Array.from({ length: 16 }, (_, i) => "/tmp/art-" + i + ".png"),
    ].join(" ");
    actions.requestMediaPreviewUrl.mockImplementation(async (path: string) => {
      if (path === "a.png" || path === "/tmp/art-0.png") return { path, url: "/broken" };
      throw new Error("missing");
    });
    const { container } = render(<MarkdownView assistantMessageId="a" text={text} />);
    await waitFor(() => expect(container.querySelectorAll("img")).toHaveLength(2));
    expect(actions.requestMediaPreviewUrl).toHaveBeenCalledTimes(12);
    expect(actions.requestMediaPreviewUrl).not.toHaveBeenCalledWith("/tmp/art-10.png");
    for (const image of container.querySelectorAll("img")) fireEvent.error(image);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-slot="assistant-image-strip"]')).toBeNull();
    const fallback = within(container).getByRole("button", { name: "预览 a.png" });
    expect(fallback).toHaveTextContent("原图");
    fireEvent.click(fallback);
    expect(actions.openMediaPreview).toHaveBeenLastCalledWith("a.png");
    expect(within(container).getByRole("button", { name: "预览 missing.png" })).toHaveTextContent(
      "不存在",
    );
  });

  it("does not treat file-shaped labels on external links as local paths", () => {
    const text = "[`old.png`](https://example.org/guides) ![图](https://example.org/art.png)";
    const { container } = render(<MarkdownView text={text} assistantMessageId="m" />);
    expect(container.querySelector("img")?.src).toBe("https://example.org/art.png");
    expect(actions.requestMediaPreviewUrl).not.toHaveBeenCalled();
  });

  it("does not probe partial, non-assistant or on-primary content", () => {
    const text = "![图](/tmp/img.png) `pic.png` /path/old.png";
    const { rerender } = render(<MarkdownView text={text} assistantMessageId="m" isPartial />);
    rerender(<MarkdownView text={text} assistantMessageId="m" tone="on-primary" />);
    rerender(<MarkdownView text={text} />);
    expect(actions.requestMediaPreviewUrl).not.toHaveBeenCalled();
  });

  it("sets data-scroll-right on overflowing code blocks and tables until scrolled to the end", () => {
    const { container } = render(
      <MarkdownView
        text={[
          "```ts",
          "const veryLongIdentifier = 'abcdefghijklmnopqrstuvwxyz0123456789';",
          "```",
          "",
          "| A | B | C | D |",
          "| - | - | - | - |",
          "| 1 | 2 | 3 | 4 |",
        ].join("\n")}
      />,
    );
    const codeScroll = container.querySelector<HTMLElement>(".dev-code-scroll")!;
    const tableScroll = container.querySelector<HTMLElement>(
      '[data-slot="markdown-table-wrapper"]',
    )!;
    for (const el of [codeScroll, tableScroll]) {
      Object.defineProperty(el, "clientWidth", { configurable: true, value: 200 });
      Object.defineProperty(el, "scrollWidth", { configurable: true, value: 420 });
      Object.defineProperty(el, "scrollLeft", { configurable: true, writable: true, value: 0 });
      fireEvent.scroll(el);
      expect(el.dataset.scrollRight).toBe("true");

      el.scrollLeft = 220;
      fireEvent.scroll(el);
      expect(el.dataset.scrollRight).toBeUndefined();
    }
  });

  it("uses --dev-primary-ink instead of primary-foreground for links inside soft user bubbles", () => {
    const { container } = render(
      <MarkdownView tone="on-primary" text="查看 /tmp/shot.png 以及 https://example.com/demo" />,
    );
    const localLink = container.querySelector('[data-slot="inline-image-preview-link"]')!;
    const webLink = container.querySelector('[data-slot="inline-web-link"]')!;
    for (const el of [localLink, webLink]) {
      expect(el).toHaveClass("text-[var(--dev-primary-ink)]");
      expect(el).not.toHaveClass("text-primary-foreground");
    }
  });
});
