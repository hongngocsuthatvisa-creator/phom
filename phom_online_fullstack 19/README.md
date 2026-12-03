# Phỏm Online (Tá Lả) - Node.js + Socket.IO

Mã nguồn server-client hoàn chỉnh để chơi Phỏm online với bạn bè:
- **Tạo phòng & Xin vào bàn (Request + Buy-in):** Người chơi nhập tên và số điểm muốn bắt đầu, Chủ phòng (Host) duyệt hoặc từ chối.
- **Bảo mật bài (Server-Authoritative):** Server giữ bộ bài và chỉ gửi bài trên tay cho đúng socket của từng người.
- **Bảng Lãi/Lỗ Tổng:** Theo dõi điểm khởi đầu, điểm hiện tại và tổng lãi/lỗ xuyên suốt nhiều ván.
- **Cài đặt đầy đủ:** Thời gian mỗi lượt, điểm ăn con 1/con 2, Ù thường/Ù tròn, trừ Về Nhì/Ba/Bét/Cháy.

## Cách chạy trên máy (Local)
```bash
npm install
npm start
```
Mở trình duyệt tại `http://localhost:3000`.

## Cách chơi online với bạn bè
Đẩy thư mục này lên **Render**, **Railway** hoặc **Glitch**, sau đó gửi đường link web cho bạn bè cùng truy cập, nhập mã phòng và gửi Request vào bàn.
