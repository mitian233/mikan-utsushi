import { describe, expect, it } from "vitest";
import { normalizeQQMessage } from "../src/normalize";

describe("normalizeQQMessage", () => {
  it("collects quoted images from a group mention without exposing signed URLs in details", () => {
    const photo = { content_type: "image/jpeg", url: "https://example.test/photo?rkey=signed" };
    const nested = { filename: "nested.png", url: "https://example.test/nested" };
    const result = normalizeQQMessage({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: {
      id: "mention", group_openid: "group", author: { member_openid: "speaker" },
      message_type: 103, msg_elements: [
        { attachments: [photo, { ...nested, content_type: "file" }] },
        { msg_elements: [{ attachments: [nested, photo] }] },
      ],
    } });
    expect(result).toMatchObject({ requiresReply: true, text: "[引用消息]",
      images: [{ url: photo.url }, { url: nested.url, fileId: nested.filename }] });
    expect(JSON.stringify(result?.qqDetails)).not.toContain("https://");
  });

  it("normalizes a QQ group mention with an image and reply reference", () => {
    const result = normalizeQQMessage({
      id: "event-group-1",
      op: 0,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "message-group-1",
        group_openid: "group-openid-1",
        content: " hello ",
        timestamp: "2026-09-15T00:00:00.000Z",
        attachments: [
          {
            url: "https://multimedia.nt.qq.com/image-1",
            filename: "cat.jpg",
          },
        ],
        message_reference: {
          message_id: "message-before-1",
        },
        message_scene: {
          source: "default",
          ext: ["msg_idx=REFIDX_group-1==", "auth_token=token"],
        },
        author: {
          member_openid: "member-openid-1",
          user_openid: "must-not-be-used-for-group",
          username: "Mikan",
        },
      },
    });

    expect(result).toMatchObject({
      platform: "qq",
      eventId: "event-group-1",
      messageId: "message-group-1",
      chatId: "group-openid-1",
      chatKind: "group",
      userId: "member-openid-1",
      text: "hello",
      images: [{ url: "https://multimedia.nt.qq.com/image-1", fileId: "cat.jpg" }],
      replyToMessageId: "message-before-1",
      requiresReply: true,
      quoteReferenceId: "REFIDX_group-1==",
    });
  });

  it("does not require a quote for GROUP_MESSAGE_CREATE without a bot mention", () => {
    const result = normalizeQQMessage({
      id: "event-group-all-1",
      op: 0,
      t: "GROUP_MESSAGE_CREATE",
      d: {
        id: "message-group-all-1",
        group_openid: "group-openid-1",
        content: "hello everyone",
        timestamp: "2026-09-15T00:00:00.000Z",
        author: {
          member_openid: "member-openid-1",
          username: "Mikan",
        },
      },
    });

    expect(result).toMatchObject({
      eventId: "event-group-all-1",
      messageId: "message-group-all-1",
      chatId: "group-openid-1",
      chatKind: "group",
      userId: "member-openid-1",
      text: "hello everyone",
      requiresReply: false,
    });
  });

  it("requires a quote when GROUP_MESSAGE_CREATE mentions this bot", () => {
    const result = normalizeQQMessage({
      id: "event-group-mention-1",
      op: 0,
      t: "GROUP_MESSAGE_CREATE",
      d: {
        id: "message-group-mention-1",
        group_openid: "group-openid-1",
        content: "hello",
        timestamp: "2026-09-15T00:00:00.000Z",
        mentions: [
          { id: "someone-else", bot: false },
          { id: "bot-openid-1", is_you: true, bot: true },
        ],
        author: {
          member_openid: "member-openid-1",
          username: "Mikan",
        },
      },
    });

    expect(result).toMatchObject({
      messageId: "message-group-mention-1",
      requiresReply: true,
    });
  });

  it("uses the C2C user OpenID for both the conversation and author", () => {
    const result = normalizeQQMessage({
      id: "event-c2c-1",
      op: 0,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "message-c2c-1",
        content: "hello directly",
        timestamp: "2026-09-15T00:00:00.000Z",
        attachments: [
          {
            url: "https://multimedia.nt.qq.com/c2c-image-1",
            filename: "direct.jpg",
          },
        ],
        message_reference: {
          message_id: "message-before-c2c-1",
        },
        author: {
          user_openid: "user-openid-1",
          username: "Mikan",
        },
      },
    });

    expect(result).toMatchObject({
      platform: "qq",
      eventId: "event-c2c-1",
      messageId: "message-c2c-1",
      chatId: "user-openid-1",
      chatKind: "c2c",
      userId: "user-openid-1",
      text: "hello directly",
      images: [{ url: "https://multimedia.nt.qq.com/c2c-image-1", fileId: "direct.jpg" }],
      replyToMessageId: "message-before-c2c-1",
    });
  });

  it("uses the envelope event id and falls back to the message id", () => {
    const withEnvelopeId = normalizeQQMessage({
      id: "envelope-event-id",
      op: 0,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "message-id-present",
        group_openid: "group-openid-1",
        content: "hello",
        author: { member_openid: "member-openid-1" },
      },
    });
    const withoutEnvelopeId = normalizeQQMessage({
      op: 0,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "message-id-fallback",
        group_openid: "group-openid-1",
        content: "hello",
        author: { member_openid: "member-openid-1" },
      },
    });

    expect(withEnvelopeId?.eventId).toBe("envelope-event-id");
    expect(withoutEnvelopeId?.eventId).toBe("message-id-fallback");
  });

  it("rejects a group message without member_openid even when user_openid is present", () => {
    const result = normalizeQQMessage({
      id: "event-group-missing-member-1",
      op: 0,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "message-group-missing-member-1",
        group_openid: "group-openid-1",
        content: "hello",
        author: {
          user_openid: "must-not-be-used-for-group",
        },
      },
    });

    expect(result).toBeNull();
  });

  it("does not fall back to author.user_openid for a group member", () => {
    const result = normalizeQQMessage({
      id: "event-group-2",
      op: 0,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "message-group-2",
        group_openid: "group-openid-2",
        content: "hello",
        author: {
          member_openid: "member-openid-2",
          user_openid: "different-user-openid",
        },
      },
    });

    expect(result?.userId).toBe("member-openid-2");
  });

  it("ignores supported messages that contain neither text nor images", () => {
    expect(
      normalizeQQMessage({
        id: "event-empty-1",
        op: 0,
        t: "GROUP_MESSAGE_CREATE",
        d: {
          id: "message-empty-1",
          group_openid: "group-openid-1",
          content: "   ",
          attachments: [],
          author: { member_openid: "member-openid-1" },
        },
      }),
    ).toBeNull();
  });

  it("ignores unsupported QQ event types", () => {
    expect(normalizeQQMessage({ op: 0, t: "MESSAGE_CREATE", d: {} })).toBeNull();
  });
});

describe("current QQ message details", () => {
  const group = (extra: Record<string, unknown>) => normalizeQQMessage({
    op: 0, t: "GROUP_MESSAGE_CREATE",
    d: {
      id: "event", group_openid: "group",
      author: {
        member_openid: "speaker", username: "sender", member_role: "admin", member_nickname: "nickname",
        avatar: "https://example.test/avatar", bot: false, union_openid: "forbidden",
      },
      message_scene: { ext: ["auth_token=forbidden"] }, ...extra,
    },
  });

  const download = (id: number) =>
    `https://multimedia.nt.qq.com.cn/download?appid=0&fileid=sample${id}&rkey=synthetic%2Bkey&spec=0`;
  const line = (id: number, url = download(id)) =>
    `[附件${id}] 类型:图片 文件名:示例 ${id}.jpg 尺寸:128x128 大小:1234 URL:${url}`;

  it("extracts multiple quoted photos before display truncation and deduplicates structured attachments", () => {
    const result = group({ message_type: 103, msg_elements: [{
      attachments: [{ content_type: "image/jpeg", url: download(1) }],
      content: ["说明", line(1), line(2), "长".repeat(1050), line(3)].join("\r\n"),
    }] });
    expect(result?.images).toMatchObject([1, 2, 3].map(id => ({ url: download(id), quoted: true })));
    expect(result?.qqDetails?.truncated).toBe(true);
    expect(result?.qqDetails?.msg_elements?.[0]?.content).toContain("说明");
    expect(JSON.stringify(result?.qqDetails)).not.toMatch(/rkey|synthetic|download\?/);
  });

  it("only promotes complete standalone image records inside a quote", () => {
    expect(group({ content: line(1) })?.images).toEqual([]);
    expect(group({ message_type: 102, msg_elements: [{ content: line(1) }] })?.images).toEqual([]);
    const url = download(1);
    const invalid = [
      url, "看 " + line(1), line(1) + " 文字", line(1).replace("类型:图片", "类型:文件"),
      ...[
        url.replace("https:", "http:"), url.replace(".cn/", ".cn.example.test/"),
        url.replace(".cn/", ".cn@other.test/"), url.replace("/download", "/other"),
        url.replace("sample1", "x".repeat(5000)), url.replace("synthetic%2Bkey", ""),
        url.slice(0, -1), url + "#fragment", url + "&rkey=duplicate",
      ].map(value => line(1, value)),
    ];
    const result = group({ message_type: 103, msg_elements: [{ content: invalid.join("\n") }] });
    expect(result?.images).toEqual([]);
    expect(JSON.stringify(result?.qqDetails)).not.toMatch(/rkey|synthetic/);
  });

  it("redacts repeated, wrapped and boundary-crossing download credentials without losing captions", () => {
    const repeated = [line(1), "说明第二行", line(1), line(2).replace("&rkey=", "&\nrkey=")].join("\n");
    const result = group({ message_type: 103, msg_elements: [
      { content: repeated }, { content: "长".repeat(900) + "\n" + line(3) },
    ] });
    expect(result?.images.map(image => image.url)).toEqual([download(1), download(3)]);
    expect(result?.qqDetails?.msg_elements?.[0]?.content).toContain("说明第二行");
    expect(JSON.stringify(result?.qqDetails)).not.toMatch(/rkey|synthetic|download\?/);
  });

  it.each(["128*128", "128 × 128", "128x128"])("accepts QQ display units with dimensions %s", dimensions => {
    const content = line(1).replace("128x128", dimensions).replace("1234", "1.2 KB");
    const result = group({ message_type: 103, msg_elements: [{ content }] });
    expect(result?.images.map(image => image.url)).toEqual([download(1)]);
  });

  it("limits quoted photos across nested records and keeps direct ones unmarked", () => {
    const direct = { url: download(1), content_type: "image/jpeg" };
    const content = Array.from({ length: 12 }, (_, i) => line(i + 1)).join("\n");
    const result = group({ attachments: [direct], msg_elements: [{ message_type: 103, msg_elements: [{ content }] }] });
    expect(result?.images[0]).toEqual({ url: direct.url });
    expect(result?.images.slice(1)).toMatchObject(Array.from({ length: 10 }, (_, i) =>
      ({ url: download(i + 2), quoted: true })));
  });

  it("keeps direct images first and ignores unrelated forwarded attachments", () => {
    const direct = { url: "https://example.test/direct.png" };
    const quoted = { url: "https://example.test/quoted.png" };
    const msg_elements = [{ attachments: [direct, quoted] }];
    expect(group({ message_type: 103, attachments: [direct], msg_elements })?.images).toEqual([direct, { ...quoted, quoted: true }]);
    expect(group({ message_type: 102, msg_elements })?.images).toEqual([]);
  });

  it("keeps the group role, mentions, references and cards without forwarding raw QQ fields", () => {
    const result = group({
      message_type: 103,
      mentions: [{ member_openid: "other", member_role: "owner", member_nickname: "name", scope: "single", user_openid: "forbidden" }],
      msg_elements: [{
        message_type: 102, msg_idx: "idx", msg_elements: [{
          content: "sample", message_type: 3, ark_data: {
            ark_type: "miniapp", fields: { title: "title", jump_url: "https://example.test/card", unknown: "forbidden" },
          },
        }],
      }],
    });
    expect(result?.text).toBe("[引用消息]");
    expect(result?.qqDetails).toEqual({
      message_type: 103,
      author: { member_role: "admin", member_nickname: "nickname", avatar: "https://example.test/avatar", bot: false },
      mentions: [{ member_openid: "other", member_role: "owner", member_nickname: "name", scope: "single" }],
      msg_elements: [{ message_type: 102, msg_idx: "idx", msg_elements: [{
        message_type: 3, content: "sample", ark_data: { ark_type: "miniapp", fields: { title: "title", jump_url: "https://example.test/card" } },
      }] }],
    });
    expect(JSON.stringify(result)).not.toContain("forbidden");
  });

  it("keeps voice transcripts and files separate from images, including attachment-only messages", () => {
    const attachments = [
      { content_type: "voice", size: 42, asr_refer_text: "sample transcript", url: "https://example.test/forbidden" },
      { content_type: "file", filename: "data.csv", size: 30, url: "https://example.test/forbidden" },
      { content_type: "video/mp4", filename: "movie.jpg", url: "https://example.test/forbidden" },
      { filename: "archive.zip", url: "https://example.test/forbidden" },
    ];
    const result = group({ attachments });
    expect(result?.text).toBe("[语音]");
    expect(result?.images).toEqual([]);
    expect(result?.qqDetails?.attachments).toEqual(attachments.map(({ url, ...metadata }) => metadata));
    expect(JSON.stringify(result)).not.toContain("forbidden");
    const photo = { content_type: "image/png", width: 10, height: 15, url: "https://example.test/photo" };
    expect(group({ content: "look", attachments: [...attachments, photo] })).toMatchObject({
      text: "look", images: [{ url: photo.url }],
    });
  });

  it("accepts C2C nudges without group roles or identifiers", () => {
    const result = normalizeQQMessage({
      op: 0, t: "C2C_MESSAGE_CREATE", d: {
        id: "event", author: { user_openid: "user", member_role: "owner", avatar: "https://example.test/avatar" },
        mentions: [{ member_openid: "forbidden" }], message_type: 104,
        nudge: { from: { user_openid: "user", union_openid: "forbidden" }, to: { username: "bot" }, action: "戳一戳" },
      },
    });
    expect(result?.text).toBe("[戳一戳]");
    expect(result?.qqDetails).toEqual({
      message_type: 104, author: { avatar: "https://example.test/avatar" },
      nudge: { from: { user_openid: "user" }, to: { username: "bot" }, action: "戳一戳" },
    });
  });

  it("ignores unknown author roles and bounds nested and oversized content while retaining valid roles", () => {
    const invalid = group({ author: { member_openid: "speaker", member_role: ["admin"] }, content: "text" });
    expect(invalid?.qqDetails?.author?.member_role).toBeUndefined();
    let nested: Record<string, unknown> = { content: "too deep" };
    for (let i = 0; i < 10; i++) nested = { msg_elements: [nested] };
    const result = group({
      message_type: 102,
      msg_elements: [nested, ...Array(300).fill({ content: "群".repeat(30_000) })],
    });
    expect(result?.text).toBe("[聊天记录]");
    expect(result?.qqDetails).toMatchObject({ author: { member_role: "admin" }, truncated: true });
    const encoded = JSON.stringify(result?.qqDetails);
    expect(encoded).not.toContain("too deep");
    expect(new TextEncoder().encode(encoded).length).toBeLessThanOrEqual(12 * 1024);
  });
});

it("keeps card titles but excludes embedded credentials and non-web links in optional details", () => {
  const message = normalizeQQMessage({
    op: 0, t: "C2C_MESSAGE_CREATE",
    d: {
      id: "event", author: { user_openid: "user", avatar: "https://example.test/avatar?auth_token=forbidden" },
      ark_data: { fields: { title: "card", jump_url: "https://bad:forbidden@example.test", preview: "javascript:forbidden" } },
    },
  });
  expect(message?.text).toBe("[分享卡片]");
  expect(message?.qqDetails?.ark_data).toEqual({ fields: { title: "card" } });
  expect(JSON.stringify(message?.qqDetails)).not.toContain("forbidden");
});

it("keeps the trusted group reference index apart from the command's own quote index", () => {
  const normalized = normalizeQQMessage({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: {
    id: "id", group_openid: "group", author: { member_openid: "mod", member_role: "admin" }, content: "撤回这条消息",
    message_scene: { ext: ["ref_msg_idx=REFIDX_other==", "msg_idx=REFIDX_this==", "auth_token=private-value"] },
  } });
  expect(normalized?.qqDetails?.ref_msg_idx).toBe("REFIDX_other==");
  expect(normalized?.quoteReferenceId).toBe("REFIDX_this==");
  expect(JSON.stringify(normalized)).not.toContain("private-value");
});
