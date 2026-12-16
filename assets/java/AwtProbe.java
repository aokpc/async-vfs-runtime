import java.awt.*;
import java.awt.event.*;
import java.awt.image.BufferedImage;
import java.io.*;
import javax.imageio.ImageIO;
import javax.swing.*;

public class AwtProbe {
    public static void main(String[] args) throws Exception {
        String mode = args.length > 0 ? args[0] : "headless";
        System.out.println("mode=" + mode);
        System.out.println("DISPLAY=" + System.getenv("DISPLAY"));
        System.out.println("headless=" + GraphicsEnvironment.isHeadless());

        // BufferedImage + Graphics2D (headless でも可能なはず)
        BufferedImage img = new BufferedImage(64, 48, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = img.createGraphics();
        g.setColor(Color.RED);
        g.fillRect(0, 0, 64, 48);
        g.setColor(Color.GREEN);
        g.fillRect(10, 10, 20, 20);
        g.setColor(Color.WHITE);
        g.drawString("Hi", 40, 30);
        g.dispose();
        System.out.printf("pixel(0,0)=%08x pixel(15,15)=%08x%n",
            img.getRGB(0, 0), img.getRGB(15, 15));
        int[] px = img.getRGB(0, 0, 64, 48, null, 0, 64);
        System.out.println("getRGB array len=" + px.length);
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        boolean png = ImageIO.write(img, "png", bos);
        System.out.println("png write=" + png + " bytes=" + bos.size());

        if (mode.equals("headless")) {
            try {
                Frame f = new Frame("probe");
                f.setSize(200, 100);
                f.setVisible(true);
                System.out.println("Frame shown (unexpected in headless)");
            } catch (Throwable t) {
                System.out.println("Frame error: " + t);
            }
            try {
                JFrame jf = new JFrame("probe");
                jf.add(new JButton("ok"));
                jf.setSize(200, 100);
                jf.setVisible(true);
                System.out.println("JFrame shown (unexpected in headless)");
            } catch (Throwable t) {
                System.out.println("JFrame error: " + t);
            }
            System.out.println("DONE");
            return;
        }

        // GUI: AWT Frame + Swing JFrame を表示して保持
        Frame f = new Frame("AWT probe");
        Canvas canvas = new Canvas() {
            public void paint(Graphics gr) {
                gr.setColor(Color.RED);
                gr.fillRect(0, 0, getWidth(), getHeight());
                gr.setColor(Color.GREEN);
                gr.fillRect(10, 10, 40, 40);
            }
        };
        f.add(canvas);
        f.addWindowListener(new WindowAdapter() {
            public void windowClosing(WindowEvent e) {
                System.out.println("AWT WINDOW_CLOSING");
                f.dispose();
                System.out.println("AWT DISPOSED");
            }
        });
        f.setSize(240, 160);
        f.setVisible(true);
        System.out.println("Frame visible=" + f.isVisible()
            + " size=" + f.getWidth() + "x" + f.getHeight());

        JFrame jf = new JFrame("Swing probe");
        JButton btn = new JButton("Click me");
        btn.addActionListener(e -> System.out.println("BUTTON CLICKED"));
        JTextField field = new JTextField("");
        field.addKeyListener(new KeyAdapter() {
            public void keyTyped(KeyEvent e) {
                System.out.println("KEY TYPED " + e.getKeyChar()
                    + " text=" + field.getText());
            }
            public void keyPressed(KeyEvent e) {
                System.out.println("KEY PRESSED code=" + e.getKeyCode()
                    + " char=" + e.getKeyChar());
            }
        });
        field.addActionListener(e ->
            System.out.println("FIELD ACTION text=" + field.getText()));
        jf.setLayout(new BorderLayout());
        jf.add(field, BorderLayout.NORTH);
        jf.add(btn, BorderLayout.CENTER);
        jf.setDefaultCloseOperation(JFrame.DO_NOTHING_ON_CLOSE);
        jf.addWindowListener(new WindowAdapter() {
            public void windowClosing(WindowEvent e) {
                System.out.println("SWING WINDOW_CLOSING");
                jf.dispose();
                System.out.println("SWING DISPOSED");
            }
        });
        jf.setSize(240, 120);
        jf.setLocation(260, 0);
        jf.setVisible(true);
        System.out.println("JFrame visible=" + jf.isVisible());
        System.out.println("GUI READY");
        Thread.sleep(180000);
        System.out.println("DONE");
    }
}
