const s = self;
s.onmessage = async ({ data: e }) => {
	try {
		const a = "string" == typeof e ? e : await e.text();
		s.postMessage({
			ok: !0,
			value: JSON.parse(a)
		});
	} catch (a) {
		s.postMessage({
			ok: !1,
			message: a instanceof Error ? a.message : "JSON 数据无法解析"
		});
	}
};
