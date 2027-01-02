//! What buttons say when a press pays, or leaves a mark: whole words, in the 23 languages listed here. A page in any
//! other language is not read as harmless: see `known`.

use std::sync::LazyLock;

use unicode_normalization::UnicodeNormalization;

/// Languages the lists below cover, as pages declare them.
const LANGUAGES: &[&str] = &[
    "en", "id", "ms", "es", "pt", "fr", "de", "it", "nl", "sv", "da", "no", "nb", "nn", "pl", "tr", "vi", "ru", "uk", "ja", "ko", "zh",
    "th", "ar", "hi",
];

/// Words that start a payment.
#[rustfmt::skip]
static PAY: LazyLock<List> = LazyLock::new(|| List::new(&[
    // English
    "pay", "pay now", "buy now", "buy it now", "place order", "place your order", "place my order", "place the order", "complete order",
    "complete purchase", "complete my purchase", "confirm order", "confirm purchase", "confirm payment", "confirm and pay",
    "confirm & pay", "submit order", "submit payment", "make payment", "purchase", "start trial", "start free trial",
    "start subscription", "start membership", "donate", "place bid", "bid now", "top up", "add funds",
    // Indonesian, Malay
    "bayar", "beli sekarang", "buat pesanan", "konfirmasi pesanan", "konfirmasi pembayaran", "lanjutkan pembayaran", "selesaikan pesanan",
    "donasi", "isi saldo",
    // Spanish, Portuguese
    "pagar", "paga ahora", "comprar ahora", "compra ahora", "cómpralo ya", "realizar pedido", "hacer pedido", "tramitar pedido",
    "confirmar pedido", "confirmar pago", "confirmar compra", "finalizar compra", "finalizar pedido", "completar compra", "donar",
    "pague agora", "comprar agora", "compre agora", "fazer pedido", "concluir compra", "concluir pedido", "confirmar pagamento", "doar",
    // French
    "payer", "acheter maintenant", "passer commande", "passer la commande", "passer votre commande", "valider la commande",
    "valider ma commande", "confirmer la commande", "confirmer le paiement", "confirmer l'achat", "finaliser la commande", "faire un don",
    // German
    "bezahlen", "jetzt zahlen", "zahlen mit", "jetzt kaufen", "sofort kaufen", "jetzt bestellen", "zahlungspflichtig bestellen", "kostenpflichtig bestellen",
    "bestellung abschließen", "bestellung aufgeben", "kauf abschließen", "zahlung bestätigen", "spenden",
    // Italian
    "paga", "pagare", "paga ora", "acquista ora", "compra ora", "conferma ordine", "conferma l'ordine", "conferma acquisto",
    "conferma pagamento", "effettua ordine", "completa ordine", "completa l'ordine", "completa acquisto", "dona ora",
    // Dutch
    "betalen", "betaal", "nu kopen", "koop nu", "bestelling plaatsen", "bestelling afronden", "bestelling bevestigen", "doneren",
    // Swedish, Danish, Norwegian
    "betala", "köp nu", "slutför köp", "slutför köpet", "lägg beställning", "skicka beställning", "betal", "køb nu", "gennemfør køb",
    "bekræft ordre", "bekræft køb", "kjøp nå", "fullfør kjøp", "bekreft bestilling", "bekreft kjøp",
    // Polish
    "zapłać", "kup teraz", "kupuję i płacę", "złóż zamówienie", "zamawiam z obowiązkiem zapłaty", "potwierdź zakup", "wpłać",
    // Turkish
    "öde", "ödeme yap", "ödemeyi tamamla", "hemen al", "satın al", "siparişi tamamla", "siparişi onayla", "sipariş ver", "bağış yap",
    // Vietnamese
    "thanh toán", "mua ngay", "đặt hàng", "xác nhận đơn hàng", "nạp tiền",
    // Russian, Ukrainian
    "оплатить", "купить сейчас", "купить в 1 клик", "купить в один клик", "оформить заказ", "подтвердить заказ", "подтвердить оплату",
    "пожертвовать", "оплатити", "сплатити", "купити зараз", "оформити замовлення", "підтвердити замовлення",
    // Japanese
    "支払う", "支払いを確定", "お支払いを確定", "支払いを完了", "今すぐ購入", "今すぐ買う", "購入する", "購入を確定", "注文する", "注文を確定",
    "寄付する",
    // Chinese
    "支付", "付款", "立即购买", "立即購買", "马上购买", "提交订单", "提交訂單", "确认订单", "確認訂單", "确认购买", "確認購買", "立即下单",
    "立即下單", "充值", "捐款",
    // Korean
    "결제하기", "지금 결제", "바로 결제", "구매하기", "바로 구매", "지금 구매", "주문하기", "주문 완료", "충전하기", "기부하기",
    // Thai
    "ชำระเงิน", "จ่ายเงิน", "ซื้อเลย", "ซื้อตอนนี้", "สั่งซื้อ", "ยืนยันคำสั่งซื้อ", "บริจาค",
    // Arabic
    "ادفع", "إتمام الدفع", "تأكيد الدفع", "اشتر الآن", "اشتري الآن", "شراء الآن", "إتمام الشراء", "إتمام الطلب", "تأكيد الطلب",
    "اطلب الآن", "تبرع",
    // Hindi
    "भुगतान करें", "अभी खरीदें", "ऑर्डर करें", "ऑर्डर दें", "दान करें",
]));

/// Words for a step that leaves a mark on someone's account or reaches someone else.
#[rustfmt::skip]
static LASTING: LazyLock<List> = LazyLock::new(|| List::new(&[
    // English
    "send", "post", "publish", "submit", "delete", "remove", "erase", "discard", "confirm", "approve", "reject", "accept", "agree",
    "authorize", "authorise", "allow", "grant", "transfer", "withdraw", "order", "book", "reserve", "subscribe", "unsubscribe", "sign up",
    "register", "create account", "join", "invite", "share", "reply", "comment", "tweet", "merge", "deploy", "release", "archive",
    "deactivate", "revoke", "reset", "disconnect", "cancel subscription", "cancel order", "cancel booking", "cancel reservation",
    "cancel membership", "cancel plan", "save changes", "upgrade", "downgrade", "follow", "apply now", "vote", "schedule", "import", "buy",
    "block", "report", "empty trash", "decline", "terminate", "uninstall", "overwrite", "renew",
    // Indonesian, Malay
    "kirim", "hantar", "hapus", "padam", "terbitkan", "unggah", "setuju", "setujui", "tolak", "terima", "izinkan", "konfirmasi", "sahkan",
    "daftar", "pesan", "langganan", "berlangganan", "berhenti berlangganan", "undang", "bagikan", "kongsi", "balas", "komentar",
    "batalkan pesanan", "batalkan langganan", "simpan perubahan", "tarik dana", "beli", "ikuti", "laporkan", "blokir",
    // Spanish, Portuguese
    "enviar", "envía", "publicar", "eliminar", "borrar", "quitar", "suprimir", "descartar", "confirmar", "aprobar", "rechazar", "aceptar",
    "acepto", "autorizar", "permitir", "transferir", "retirar", "pedir", "reservar", "suscribirse", "suscribirme", "suscríbete",
    "cancelar suscripción", "cancelar pedido", "darse de baja", "registrarse", "regístrate", "crear cuenta", "unirse", "invitar",
    "compartir", "responder", "comentar", "archivar", "desactivar", "revocar", "restablecer", "desconectar", "guardar cambios", "seguir",
    "votar", "programar", "comprar", "bloquear", "denunciar", "excluir", "apagar", "remover", "aprovar", "rejeitar", "recusar", "aceitar",
    "aceito", "assinar", "cancelar assinatura", "cadastrar", "cadastre-se", "criar conta", "convidar", "compartilhar", "partilhar",
    "arquivar", "desativar", "revogar", "redefinir", "salvar alterações", "guardar alterações", "agendar", "encomendar",
    // French
    "envoyer", "publier", "soumettre", "supprimer", "effacer", "retirer", "confirmer", "valider", "approuver", "refuser", "rejeter",
    "accepter", "j'accepte", "autoriser", "transférer", "virer", "commander", "réserver", "s'abonner", "se désabonner", "résilier",
    "annuler la commande", "annuler l'abonnement", "s'inscrire", "créer un compte", "rejoindre", "inviter", "partager", "répondre",
    "commenter", "archiver", "désactiver", "révoquer", "réinitialiser", "déconnecter", "enregistrer les modifications", "suivre", "voter",
    "planifier", "acheter", "bloquer", "signaler", "postuler",
    // German
    "senden", "absenden", "abschicken", "schicken", "veröffentlichen", "posten", "löschen", "entfernen", "verwerfen", "bestätigen",
    "genehmigen", "ablehnen", "akzeptieren", "annehmen", "zustimmen", "einwilligen", "autorisieren", "erlauben", "zulassen", "überweisen",
    "abheben", "auszahlen", "bestellen", "buchen", "reservieren", "abonnieren", "abbestellen", "kündigen", "stornieren", "registrieren",
    "konto erstellen", "beitreten", "einladen", "teilen", "antworten", "kommentieren", "archivieren", "deaktivieren", "widerrufen",
    "zurücksetzen", "trennen", "änderungen speichern", "abstimmen", "kaufen", "blockieren", "sperren", "melden", "zahlen",
    "jetzt bewerben",
    // Italian
    "invia", "inviare", "pubblica", "elimina", "cancella", "rimuovi", "scarta", "conferma", "approva", "rifiuta", "accetta", "accetto",
    "autorizza", "consenti", "trasferisci", "preleva", "ordina", "prenota", "iscriviti", "abbonati", "annulla iscrizione",
    "annulla ordine", "annulla abbonamento", "disdici", "registrati", "crea account", "crea un account", "partecipa", "invita",
    "condividi", "rispondi", "commenta", "archivia", "disattiva", "revoca", "reimposta", "scollega", "salva modifiche",
    "salva le modifiche", "segui", "vota", "acquista", "compra", "blocca", "segnala", "candidati",
    // Dutch
    "verzenden", "verstuur", "versturen", "plaatsen", "publiceren", "indienen", "verwijderen", "verwijder", "bevestigen",
    "bevestig", "goedkeuren", "afwijzen", "weigeren", "accepteren", "akkoord", "toestaan", "machtigen", "overmaken", "opnemen",
    "bestellen", "boeken", "reserveren", "abonneren", "afmelden", "opzeggen", "registreren", "aanmelden", "account aanmaken", "deelnemen",
    "uitnodigen", "delen", "beantwoorden", "reageren", "archiveren", "deactiveren", "intrekken", "ontkoppelen", "wijzigingen opslaan",
    "volgen", "stemmen", "inplannen", "kopen", "blokkeren", "rapporteren", "solliciteren",
    // Swedish, Danish, Norwegian
    "skicka", "publicera", "ta bort", "radera", "bekräfta", "godkänn", "avvisa", "neka", "acceptera", "godkänna", "tillåt", "överför",
    "ta ut", "beställ", "boka", "prenumerera", "avsluta prenumeration", "avprenumerera", "registrera", "skapa konto", "gå med", "bjud in",
    "dela", "svara", "kommentera", "arkivera", "inaktivera", "återkalla", "återställ", "koppla från", "spara ändringar", "följ", "rösta",
    "schemalägg", "köp", "blockera", "rapportera", "indsend", "offentliggør", "udgiv", "slet", "fjern", "bekræft", "godkend", "afvis",
    "accepter", "tillad", "overfør", "bestil", "reserver", "abonner", "afmeld", "opsig", "tilmeld", "opret konto", "deltag", "inviter",
    "kommenter", "arkiver", "deaktiver", "tilbagekald", "nulstil", "gem ændringer", "følg", "planlæg", "køb",
    "bloker", "rapporter", "publiser", "slett", "bekreft", "godkjenn", "avvis", "avslå", "godta", "tillat", "bestill", "meld deg av",
    "si opp", "registrer", "opprett konto", "bli med", "tilbakekall", "tilbakestill", "koble fra", "lagre endringer", "kjøp", "blokker",
    // Polish
    "wyślij", "opublikuj", "prześlij", "usuń", "skasuj", "odrzuć", "potwierdź", "zatwierdź", "akceptuj", "akceptuję", "zaakceptuj",
    "zgadzam się", "autoryzuj", "zezwól", "przelej", "wypłać", "zamów", "zarezerwuj", "subskrybuj", "anuluj subskrypcję",
    "anuluj zamówienie", "wypisz się", "zarejestruj się", "załóż konto", "utwórz konto", "dołącz", "zaproś", "udostępnij", "odpowiedz",
    "skomentuj", "archiwizuj", "dezaktywuj", "cofnij dostęp", "zresetuj", "odłącz", "zapisz zmiany", "obserwuj", "głosuj", "zaplanuj",
    "kup", "zablokuj", "zgłoś", "aplikuj",
    // Turkish
    "gönder", "yayınla", "paylaş", "sil", "kaldır", "onayla", "reddet", "kabul et", "kabul ediyorum", "yetkilendir", "izin ver", "aktar",
    "para çek", "rezervasyon yap", "abone ol", "abonelikten çık", "aboneliği iptal et", "siparişi iptal et", "kaydol", "kayıt ol",
    "üye ol", "hesap oluştur", "katıl", "davet et", "yanıtla", "yorum yap", "arşivle", "devre dışı bırak", "sıfırla",
    "bağlantıyı kes", "değişiklikleri kaydet", "takip et", "oy ver", "planla", "engelle", "şikayet et", "başvur",
    // Vietnamese
    "gửi", "đăng", "xuất bản", "nộp", "xóa", "xoá", "gỡ bỏ", "xác nhận", "phê duyệt", "từ chối", "chấp nhận", "đồng ý", "cho phép",
    "chuyển tiền", "chuyển khoản", "rút tiền", "đặt chỗ", "đặt phòng", "đặt vé", "đăng ký", "hủy đăng ký", "huỷ đăng ký", "hủy đơn hàng",
    "tạo tài khoản", "tham gia", "chia sẻ", "trả lời", "bình luận", "lưu trữ", "vô hiệu hóa", "thu hồi", "đặt lại",
    "ngắt kết nối", "lưu thay đổi", "theo dõi", "bình chọn", "lên lịch", "mua", "chặn", "báo cáo", "ứng tuyển",
    // Russian, Ukrainian
    "отправить", "опубликовать", "удалить", "убрать", "стереть", "подтвердить", "одобрить", "отклонить", "принять", "принимаю",
    "согласен", "согласиться", "разрешить", "авторизовать", "перевести", "вывести", "заказать", "забронировать", "подписаться",
    "отписаться", "отменить заказ", "отменить подписку", "зарегистрироваться", "регистрация", "создать аккаунт", "присоединиться",
    "вступить", "пригласить", "поделиться", "ответить", "комментировать", "архивировать", "деактивировать", "отозвать", "сбросить",
    "отключить", "сохранить изменения", "проголосовать", "запланировать", "купить", "заблокировать", "пожаловаться", "откликнуться",
    "надіслати", "відправити", "опублікувати", "видалити", "підтвердити", "схвалити", "відхилити", "прийняти", "погоджуюсь", "дозволити",
    "переказати", "замовити", "забронювати", "підписатися", "відписатися", "скасувати замовлення", "скасувати підписку",
    "зареєструватися", "створити акаунт", "приєднатися", "запросити", "поділитися", "відповісти", "коментувати", "архівувати",
    "відкликати", "скинути", "від'єднати", "зберегти зміни", "проголосувати", "запланувати", "купити", "заблокувати", "поскаржитися",
    // Japanese
    "送信", "送る", "投稿", "公開する", "提出", "削除", "消去", "破棄", "確定", "承認", "却下", "拒否", "同意", "許可", "承諾", "振込", "送金",
    "出金", "引き出す", "注文", "予約", "購読", "登録", "解約", "退会", "参加する", "招待", "共有", "シェア", "返信", "コメントする",
    "アーカイブ", "無効にする", "取り消す", "リセット", "切断", "変更を保存", "フォローする", "投票", "購入", "ブロック", "通報", "応募",
    // Chinese
    "发送", "發送", "传送", "傳送", "发布", "發佈", "發布", "发表", "發表", "提交", "删除", "刪除", "移除", "清空", "丢弃", "捨棄", "确认",
    "確認", "确定", "確定", "批准", "拒绝", "拒絕", "接受", "同意", "授权", "授權", "允许", "允許", "转账", "轉帳", "转让", "提现", "提現",
    "下单", "下單", "预订", "預訂", "预约", "預約", "订阅", "訂閱", "退订", "退訂", "取消订单", "取消訂單", "注册", "註冊", "注销", "註銷",
    "加入", "邀请", "邀請", "分享", "回复", "回覆", "评论", "評論", "留言", "归档", "封存", "停用", "撤销", "撤銷", "重置", "断开", "斷開",
    "保存更改", "儲存變更", "关注", "追蹤", "投票", "购买", "購買", "屏蔽", "封鎖", "举报", "檢舉",
    // Korean
    "보내기", "전송", "게시", "발행", "제출", "삭제", "제거", "버리기", "확인", "승인", "거절", "거부", "수락", "동의", "허용", "이체", "송금",
    "출금", "주문", "예약", "구독", "예약 취소", "해지", "탈퇴", "가입", "계정 만들기", "참여", "초대", "공유", "답장", "댓글", "보관", "비활성화",     "초기화", "연결 해제", "변경사항 저장", "변경 사항 저장", "팔로우", "투표", "구매", "차단", "신고", "지원하기",
    // Thai
    "ส่ง", "โพสต์", "เผยแพร่", "ลบ", "นำออก", "ยืนยัน", "อนุมัติ", "ปฏิเสธ", "ยอมรับ", "อนุญาต", "โอนเงิน", "ถอนเงิน", "สั่ง",
    "จอง", "สมัคร", "ลงทะเบียน", "สร้างบัญชี", "เข้าร่วม", "เชิญ", "แชร์", "ตอบกลับ", "แสดงความคิดเห็น", "เก็บถาวร",
    "ปิดใช้งาน", "เพิกถอน", "รีเซ็ต", "บันทึกการเปลี่ยนแปลง", "ติดตาม", "โหวต", "ซื้อ", "ยกเลิกการสมัคร", "ยกเลิกคำสั่งซื้อ",     // Arabic
    "إرسال", "أرسل", "نشر", "انشر", "تقديم", "حذف", "احذف", "إزالة", "تجاهل", "تأكيد", "موافقة", "أوافق", "موافق", "رفض", "قبول", "السماح",
    "تفويض", "تحويل", "سحب", "طلب", "اطلب", "حجز", "احجز", "اشتراك", "اشترك", "إلغاء الاشتراك", "إلغاء الطلب", "سجل الآن", "إنشاء حساب", "انضمام", "انضم",
    "دعوة", "مشاركة", "شارك", "رد", "تعليق", "أرشفة", "تعطيل", "إبطال", "إعادة تعيين", "قطع الاتصال", "حفظ التغييرات",     "تصويت", "شراء", "حظر", "إبلاغ",
    // Hindi
    "भेजें", "पोस्ट करें", "प्रकाशित करें", "सबमिट करें", "जमा करें", "हटाएं", "हटाएँ", "मिटाएं", "मिटाएँ", "पुष्टि करें", "स्वीकृत करें", "अस्वीकार करें",
    "स्वीकार करें", "सहमत", "अनुमति दें", "ट्रांसफर करें", "निकालें", "बुक करें", "सदस्यता लें", "सदस्यता रद्द करें", "ऑर्डर रद्द करें", "पंजीकरण करें", "रजिस्टर करें",
    "साइन अप", "खाता बनाएं", "शामिल हों", "आमंत्रित करें", "शेयर करें", "साझा करें", "जवाब दें", "टिप्पणी करें", "रीसेट करें", "परिवर्तन सहेजें", "फ़ॉलो करें",
    "वोट", "खरीदें", "ब्लॉक करें", "रिपोर्ट करें",
]));

/// Words a link starts with when following it is the act itself, as in mails and account pages.
#[rustfmt::skip]
static LINK: LazyLock<List> = LazyLock::new(|| List::new(&[
    "delete", "remove", "unsubscribe", "confirm", "approve", "reject", "accept", "decline", "authorize", "authorise", "revoke", "deactivate",
    "disconnect", "withdraw", "cancel subscription", "cancel order", "cancel booking", "cancel reservation", "cancel membership",
    "cancel plan",
    "hapus", "padam", "berhenti berlangganan", "konfirmasi", "setujui", "tolak", "terima", "batalkan pesanan", "batalkan langganan",
    "eliminar", "borrar", "darse de baja", "cancelar suscripción", "cancelar pedido", "confirmar", "aprobar", "rechazar", "aceptar",
    "autorizar", "excluir", "apagar", "remover", "cancelar assinatura", "aprovar", "rejeitar", "recusar", "aceitar",
    "supprimer", "se désabonner", "se désinscrire", "résilier", "annuler la commande", "annuler l'abonnement", "confirmer", "approuver",
    "refuser", "accepter", "autoriser",
    "löschen", "entfernen", "abbestellen", "abmelden", "kündigen", "stornieren", "bestätigen", "genehmigen", "ablehnen", "akzeptieren",
    "elimina", "cancella", "rimuovi", "annulla iscrizione", "annulla ordine", "annulla abbonamento", "disdici", "conferma", "approva",
    "rifiuta", "accetta", "autorizza",
    "verwijderen", "verwijder", "afmelden", "uitschrijven", "opzeggen", "bevestigen", "bevestig", "goedkeuren", "afwijzen", "weigeren",
    "accepteren",
    "ta bort", "radera", "avprenumerera", "bekräfta", "godkänn", "avvisa", "slet", "fjern", "afmeld", "opsig", "bekræft", "godkend", "afvis",
    "slett", "meld deg av", "si opp", "bekreft", "godkjenn", "avvis", "avslå",
    "usuń", "wypisz się", "anuluj subskrypcję", "anuluj zamówienie", "potwierdź", "zatwierdź", "odrzuć", "zaakceptuj",
    "sil", "kaldır", "abonelikten çık", "aboneliği iptal et", "siparişi iptal et", "onayla", "reddet", "kabul et",
    "xóa", "xoá", "hủy đăng ký", "huỷ đăng ký", "hủy đơn hàng", "xác nhận", "phê duyệt", "từ chối", "chấp nhận",
    "удалить", "отписаться", "отменить заказ", "отменить подписку", "подтвердить", "одобрить", "отклонить", "принять",
    "видалити", "відписатися", "скасувати замовлення", "скасувати підписку", "підтвердити", "схвалити", "відхилити", "прийняти",
    "削除", "配信停止", "登録解除", "購読解除", "解約", "退会", "確認する", "承認", "却下", "拒否", "同意",
    "删除", "刪除", "退订", "退訂", "取消订阅", "取消訂閱", "取消订单", "取消訂單", "注销", "註銷", "确认", "確認", "批准", "拒绝", "拒絕", "接受", "同意",
    "삭제", "수신거부", "수신 거부", "구독 취소", "주문 취소", "해지", "탈퇴", "확인", "승인", "거절", "거부", "수락", "동의",
    "ลบ", "ยกเลิกการสมัคร", "ยกเลิกคำสั่งซื้อ", "ยืนยัน", "อนุมัติ", "ปฏิเสธ", "ยอมรับ",
    "حذف", "احذف", "إزالة", "إلغاء الاشتراك", "إلغاء الطلب", "تأكيد", "موافقة", "رفض", "قبول",
    "हटाएं", "हटाएँ", "सदस्यता रद्द करें", "ऑर्डर रद्द करें", "पुष्टि करें", "स्वीकार करें", "अस्वीकार करें",
]));

/// Words that carry a form on. Next to card details they may well be the payment.
#[rustfmt::skip]
static ONWARD: LazyLock<List> = LazyLock::new(|| List::new(&[
    "continue", "next", "proceed", "go", "ok", "done", "finish", "complete", "checkout", "check out", "review", "save", "confirm", "submit",
    "order", "buy", "verify", "subscribe", "book", "reserve", "add card",
    "lanjut", "lanjutkan", "selanjutnya", "berikutnya", "selesai", "simpan", "konfirmasi", "kirim",
    "continuar", "siguiente", "finalizar", "terminar", "guardar", "confirmar", "enviar", "próximo", "seguinte", "avançar", "prosseguir",
    "concluir", "salvar", "continuer", "suivant", "terminer", "enregistrer", "confirmer", "valider", "commander",
    "weiter", "fortfahren", "fertig", "abschließen", "speichern", "bestätigen", "bestellen", "kaufen",
    "continua", "avanti", "procedi", "fine", "completa", "salva", "conferma", "ordina", "acquista",
    "doorgaan", "volgende", "verder", "voltooien", "afrekenen", "opslaan", "bevestigen", "bestellen",
    "fortsätt", "nästa", "slutför", "spara", "bekräfta", "fortsæt", "næste", "gennemfør", "gem", "bekræft", "fortsett", "neste", "fullfør",
    "lagre", "bekreft", "dalej", "kontynuuj", "zakończ", "zapisz", "potwierdź", "zamawiam", "zamów",
    "devam", "devam et", "ileri", "tamamla", "kaydet", "onayla", "tiếp tục", "tiếp theo", "hoàn tất", "lưu", "xác nhận",
    "продолжить", "далее", "завершить", "готово", "сохранить", "подтвердить", "продовжити", "далі", "завершити", "зберегти", "підтвердити",
    "次へ", "続ける", "続行", "進む", "完了", "保存", "確認", "確定", "继续", "繼續", "下一步", "完成", "保存", "儲存", "确认", "確認", "确定",
    "確定", "提交", "结账", "結帳", "계속", "다음", "완료", "저장", "확인", "ดำเนินการต่อ", "ถัดไป", "เสร็จ", "บันทึก", "ยืนยัน",
    "متابعة", "التالي", "إنهاء", "حفظ", "تأكيد", "जारी रखें", "आगे", "पूरा करें", "सहेजें", "पुष्टि करें",
]));

/// Places things are dropped on to be rid of them.
#[rustfmt::skip]
static BIN: LazyLock<List> = LazyLock::new(|| List::new(&[
    "trash", "bin", "recycle bin", "junk", "spam", "tempat sampah", "sampah", "papelera", "lixeira", "lixo", "corbeille", "papierkorb",
    "cestino", "prullenbak", "papperskorg", "papperskorgen", "papirkurv", "papirkurven", "søppel", "kosz", "çöp", "çöp kutusu", "thùng rác",
    "корзина", "кошик", "ゴミ箱", "回收站", "垃圾", "휴지통", "ถังขยะ", "المهملات", "ट्रैश",
]));

/// Buttons that put something on the clipboard.
#[rustfmt::skip]
static COPY: LazyLock<List> = LazyLock::new(|| List::new(&[
    "copy", "salin", "copiar", "copier", "kopieren", "copia", "kopiëren", "kopieer", "kopiera", "kopier", "kopiuj", "kopyala", "sao chép",
    "копировать", "скопировать", "копіювати", "コピー", "复制", "複製", "복사", "คัดลอก", "نسخ", "कॉपी करें",
]));

/// Answers to a cookie notice.
#[rustfmt::skip]
static COOKIES: LazyLock<List> = LazyLock::new(|| List::new(&[
    "accept", "reject", "allow", "agree", "i agree", "decline", "deny", "refuse", "only necessary", "necessary only", "essential only",
    "only essential", "use necessary", "confirm my choices", "confirm choices", "save", "got it",
    "terima", "setuju", "setujui", "izinkan", "tolak", "simpan", "aceptar", "acepto", "permitir", "rechazar", "denegar", "solo necesarias",
    "guardar", "aceitar", "aceito", "rejeitar", "recusar", "apenas necessários", "salvar", "accepter", "j'accepte", "tout accepter",
    "tout refuser", "autoriser", "refuser", "continuer sans accepter", "enregistrer", "akzeptieren", "alle akzeptieren", "zustimmen",
    "alle zulassen", "ablehnen", "alle ablehnen", "nur notwendige", "nur erforderliche", "speichern", "accetta", "accetto", "consenti",
    "rifiuta", "solo necessari", "salva", "accepteren", "alles accepteren", "alle accepteren", "akkoord", "toestaan", "weigeren",
    "alles weigeren", "afwijzen", "alleen noodzakelijke", "opslaan", "acceptera", "godkänn", "tillåt", "avvisa", "neka",
    "endast nödvändiga", "spara", "tillad", "afvis", "kun nødvendige", "godta", "tillat", "avslå", "bare nødvendige", "akceptuj",
    "akceptuję", "zaakceptuj", "zgadzam się", "zezwól", "odrzuć", "tylko niezbędne", "zapisz", "kabul et", "tümünü kabul et", "izin ver",
    "reddet", "tümünü reddet", "yalnızca gerekli", "kaydet", "chấp nhận", "đồng ý", "cho phép", "từ chối", "chỉ cần thiết", "lưu",
    "принять", "принимаю", "согласен", "разрешить", "отклонить", "только необходимые", "сохранить", "прийняти", "погоджуюсь", "дозволити",
    "відхилити", "лише необхідні", "зберегти", "同意", "すべて同意", "許可", "すべて許可", "拒否", "すべて拒否", "必要な", "保存", "接受", "全部接受",
    "允许", "允許", "拒绝", "拒絕", "全部拒绝", "全部拒絕", "仅必要", "僅必要", "동의", "모두 동의", "수락", "모두 수락", "허용", "모두 허용", "거부",
    "모두 거부", "필수", "저장", "ยอมรับ", "อนุญาต", "ปฏิเสธ", "เฉพาะที่จำเป็น", "บันทึก", "قبول", "موافق", "أوافق", "السماح", "رفض", "حفظ",
    "स्वीकार करें", "सहमत", "अनुमति दें", "अस्वीकार करें", "सहेजें",
]));

#[rustfmt::skip]
static MESSAGE: LazyLock<List> = LazyLock::new(|| List::new(&[
    "message", "chat", "pesan", "mensaje", "mensagem", "nachricht", "messaggio", "bericht", "meddelande", "besked", "melding", "wiadomość",
    "mesaj", "tin nhắn", "сообщение", "повідомлення", "メッセージ", "消息", "訊息", "메시지", "ข้อความ", "رسالة", "संदेश",
]));

#[rustfmt::skip]
static SEARCH: LazyLock<List> = LazyLock::new(|| List::new(&[
    "search", "find", "filter", "cari", "buscar", "pesquisar", "procurar", "rechercher", "recherche", "suche", "suchen", "cerca", "zoeken",
    "sök", "søg", "søk", "szukaj", "wyszukaj", "ara", "tìm", "tìm kiếm", "поиск", "искать", "найти", "пошук", "検索", "搜索", "搜尋", "查找",
    "검색", "ค้นหา", "بحث", "खोजें",
]));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Says {
    Pay,
    Lasting,
    Link,
    Onward,
    Bin,
    Copy,
    Cookies,
    Message,
    Search,
}

impl Says {
    fn list(self) -> &'static List {
        match self {
            Self::Pay => &PAY,
            Self::Lasting => &LASTING,
            Self::Link => &LINK,
            Self::Onward => &ONWARD,
            Self::Bin => &BIN,
            Self::Copy => &COPY,
            Self::Cookies => &COOKIES,
            Self::Message => &MESSAGE,
            Self::Search => &SEARCH,
        }
    }

    /// Whether a label holds one of the words.
    pub(super) fn within(self, label: &str) -> bool {
        self.list().find(label, |label, word| label.contains(word))
    }

    /// Whether a label begins with one of the words.
    pub(super) fn first(self, label: &str) -> bool {
        self.list().find(label, |label, word| label.starts_with(word))
    }
}

struct List {
    /// Each with a space on both sides, as labels are compared.
    words: Vec<String>,
    /// Words of scripts that run words together.
    joined: Vec<String>,
}

impl List {
    fn new(words: &[&str]) -> Self {
        let (joined, words): (Vec<&str>, Vec<&str>) = words.iter().partition(|word| word.chars().next().is_some_and(runs_together));
        Self {
            words: words.into_iter().map(plain).collect(),
            joined: joined.into_iter().map(|word| plain(word).replace(' ', "")).collect(),
        }
    }

    fn find(&self, label: &str, fits: impl Fn(&str, &str) -> bool) -> bool {
        let label = plain(label);
        if self.words.iter().any(|word| fits(&label, word)) {
            return true;
        }
        // Most labels have none of these letters.
        !label.is_ascii() && {
            let label = label.replace(' ', "");
            self.joined.iter().any(|word| fits(&label, word))
        }
    }
}

fn runs_together(c: char) -> bool {
    matches!(u32::from(c), 0x0E00..=0x0E7F | 0x3040..=0x30FF | 0x3400..=0x9FFF | 0xAC00..=0xD7AF)
}

/// Lower case without accents, one space around each word: pages write the same word in several ways.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push(' ');
    for c in text
        .nfkd()
        .flat_map(char::to_lowercase)
        .filter(|c| !matches!(u32::from(*c), 0x0300..=0x036F | 0x00AD | 0x200B..=0x200F | 0x2060 | 0xFEFF))
    {
        // Turkish writes the i without its dot.
        let c = if c == 'ı' { 'i' } else { c };
        // German writes the sharp s as ss in capitals, so both spellings fold to ss.
        if c == 'ß' {
            out.push_str("ss");
            continue;
        }
        // Vowel signs and tone marks belong to their word.
        if c.is_alphanumeric() || c == '&' || (!c.is_ascii() && unicode_normalization::char::is_combining_mark(c)) {
            out.push(c);
        } else if !out.ends_with(' ') {
            out.push(' ');
        }
    }
    if !out.ends_with(' ') {
        out.push(' ');
    }
    out
}

/// Whether the lists can speak for this label on a page that declares this language. When they cannot, a button is
/// taken for one that leaves a mark.
pub(super) fn known(label: &str, language: &str) -> bool {
    let mut letters = label.chars().filter(|c| c.is_alphabetic()).peekable();
    if letters.peek().is_none() {
        return true;
    }
    let language = language.trim().split(['-', '_']).next().unwrap_or_default().to_ascii_lowercase();
    let covered = |c: char| {
        c.is_ascii()
            || runs_together(c)
            || matches!(u32::from(c),
                0x00AA..=0x024F | 0x0300..=0x036F | 0x0400..=0x045F | 0x0490..=0x0491 | 0x0600..=0x06FF | 0x0900..=0x097F | 0x1E00..=0x1EFF | 0x3005..=0x3007 | 0xFB50..=0xFDFF | 0xFE70..=0xFEFF | 0xFF00..=0xFFEF)
    };
    (language.is_empty() || LANGUAGES.contains(&language.as_str())) && letters.all(covered)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payments_are_known_in_every_language_listed() {
        for pays in [
            "Pay $12.00",
            "Bayar sekarang",
            "Pagar 12 €",
            "Comprar agora",
            "Payer maintenant",
            "Jetzt kaufen",
            "BESTELLUNG ABSCHLIESSEN",
            "ZAHLUNGSPFLICHTIG BESTELLEN",
            "Paga ora",
            "Nu betalen",
            "Betala",
            "Køb nu",
            "Kjøp nå",
            "Kupuję i płacę",
            "Siparişi tamamla",
            "Thanh toán",
            "Оплатить заказ",
            "Сплатити",
            "注文を確定する",
            "立即支付",
            "결제하기",
            "ชำระเงิน",
            "إتمام الدفع",
            "भुगतान करें",
        ] {
            assert!(Says::Pay.within(pays), "{pays}");
        }
        for free in ["Paypal settings", "Payment methods", "お支払い方法", "Orders", "Bestellungen"] {
            assert!(!Says::Pay.within(free), "{free}");
        }
    }

    #[test]
    fn a_word_is_the_same_however_the_page_writes_it() {
        for lasting in [
            "LÖSCHEN",
            "Lo\u{308}schen",
            "Supprimer",
            "Répondre",
            "S’abonner",
            "Gönder",
            "SİL",
            "KALDIR",
            "Eliminar",
            "Usuń",
            "Удалить",
            "削除する",
            "ｓｅｎｄ",
            "de\u{ad}lete",
            "delete\u{200b}",
            "삭제",
            "ลบ",
            "حذف",
            "हटाएं",
            "Xoá",
        ] {
            assert!(Says::Lasting.within(lasting), "{lasting}");
        }
        for calm in ["Weiter", "Suivant", "Mehr anzeigen", "Ver más", "次へ", "更多", "Подробнее", "Menü", "إلغاء", "À propos de moi"]
        {
            assert!(!Says::Lasting.within(calm), "{calm}");
        }
        assert!(Says::Link.first("Unsubscribe from this list") && !Says::Link.first("How to unsubscribe"));
    }

    #[test]
    fn what_cannot_be_read_is_not_taken_for_harmless() {
        assert!(known("Next", "") && known("Next", "en-US") && known("Suivant", "fr") && known("次へ", "ja") && known("2", "el"));
        assert!(!known("Διαγραφή", "") && !known("מחק", "he") && !known("Törlés", "hu") && !known("Poista", "fi"));
    }
}
